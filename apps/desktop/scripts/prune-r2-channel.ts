#!/usr/bin/env node

import process from "node:process";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

type RequiredEnvVar =
  | "R2_ACCOUNT_ID"
  | "R2_ACCESS_KEY_ID"
  | "R2_SECRET_ACCESS_KEY"
  | "R2_BUCKET";

const DELETE_OBJECTS_MAX_KEYS = 1000;
const DEFAULT_GRACE_HOURS = 24;

const feedManifestSchema = z.object({
  path: z.string().optional(),
  files: z.array(z.object({ url: z.string() })).optional(),
});

/** One object in the channel folder, as R2 lists it. */
export type ListedObject = {
  key: string;
  lastModified: Date;
};

/** What a prune keeps and deletes in one channel folder. */
export type PrunePlan = {
  keptSegments: string[];
  recentSegments: string[];
  newestSegments: string[];
  staleSegments: string[];
  deleteKeys: string[];
};

type KeepSource =
  | { kind: "feed"; feed: string }
  | { kind: "segment"; channelDir: string; segment: string };

type CliOptions = {
  keep: KeepSource;
  keepNewest: number;
  graceHours: number;
  dryRun: boolean;
};

/**
 * Reads the version folders an updater feed points to. Refuses a feed whose
 * files do not all sit in a version folder next to the feed, because then the
 * folders that are safe to delete cannot be known.
 */
export function readFeedVersionSegments(feedContent: string): string[] {
  const feed = feedManifestSchema.parse(parseYaml(feedContent));
  const paths = [
    ...(feed.path === undefined ? [] : [feed.path]),
    ...(feed.files ?? []).map((file) => file.url),
  ];
  if (paths.length === 0) {
    throw new Error("The feed lists no files, so nothing was deleted.");
  }

  const segments = new Set<string>();
  for (const filePath of paths) {
    const parts = filePath.split("/");
    if (
      parts.length !== 2 ||
      parts[0].length === 0 ||
      parts[0] === "." ||
      parts[0] === ".." ||
      filePath.includes(":")
    ) {
      throw new Error(
        `The feed points to ${filePath}, which is not <version>/<file>. Nothing was deleted.`,
      );
    }
    segments.add(parts[0]);
  }
  return [...segments];
}

/**
 * Plans which objects under a channel folder to delete: every version folder
 * that is not kept, except folders written within the grace period, which may
 * belong to a release that is still uploading, and the keepNewest most recently
 * written other folders. Files that sit directly in the channel folder, such
 * as the feed, are never deleted.
 */
export function planChannelPrune(options: {
  channelDir: string;
  keptSegments: string[];
  keepNewest?: number;
  objects: ListedObject[];
  now: Date;
  graceMs: number;
}): PrunePlan {
  const prefix = `${options.channelDir}/`;
  const bySegment = new Map<string, ListedObject[]>();
  for (const object of options.objects) {
    if (!object.key.startsWith(prefix)) {
      throw new Error(
        `R2 listed ${object.key}, which is outside ${prefix}. Nothing was deleted.`,
      );
    }
    const rest = object.key.slice(prefix.length);
    const slashIndex = rest.indexOf("/");
    if (slashIndex <= 0) continue;
    const segment = rest.slice(0, slashIndex);
    const group = bySegment.get(segment) ?? [];
    group.push(object);
    bySegment.set(segment, group);
  }

  const missing = options.keptSegments.filter(
    (segment) => !bySegment.has(segment),
  );
  if (missing.length > 0) {
    throw new Error(
      `The kept build ${missing.join(", ")} has no files under ${prefix} in R2. Nothing was deleted.`,
    );
  }

  const cutoff = options.now.getTime() - options.graceMs;
  const kept = new Set(options.keptSegments);
  const recentSegments: string[] = [];
  const candidates: {
    segment: string;
    objects: ListedObject[];
    newest: number;
  }[] = [];
  for (const [segment, objects] of bySegment) {
    if (kept.has(segment)) continue;
    const newest = Math.max(
      ...objects.map((object) => object.lastModified.getTime()),
    );
    if (newest > cutoff) {
      recentSegments.push(segment);
      continue;
    }
    candidates.push({ segment, objects, newest });
  }
  candidates.sort(
    (a, b) => b.newest - a.newest || a.segment.localeCompare(b.segment),
  );
  const keepNewest = options.keepNewest ?? 0;
  const newestSegments = candidates
    .slice(0, keepNewest)
    .map((candidate) => candidate.segment);
  const stale = candidates
    .slice(keepNewest)
    .sort((a, b) => a.segment.localeCompare(b.segment));

  const byName = (a: string, b: string): number => a.localeCompare(b);
  recentSegments.sort(byName);
  return {
    keptSegments: [...kept].sort(byName),
    recentSegments,
    newestSegments,
    staleSegments: stale.map((candidate) => candidate.segment),
    deleteKeys: stale.flatMap((candidate) =>
      candidate.objects.map((object) => object.key),
    ),
  };
}

const VALUE_FLAGS = new Set([
  "--feed",
  "--channel-dir",
  "--keep-segment",
  "--keep-newest",
  "--grace-hours",
]);

function readNonNegativeNumber(
  values: Map<string, string>,
  flag: string,
  fallback: number,
  requireInteger: boolean,
): number {
  const raw = values.get(flag);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  const isValid = requireInteger ? Number.isInteger : Number.isFinite;
  if (!isValid(parsed) || parsed < 0) {
    throw new Error(`Invalid ${flag} value: ${raw}`);
  }
  return parsed;
}

function parseArgs(argv: string[]): CliOptions {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (!VALUE_FLAGS.has(arg)) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    const next = argv.slice(index + 1, index + 2);
    if (next.length !== 1 || next[0].length === 0) {
      throw new Error(`${arg} requires a value`);
    }
    values.set(arg, next[0]);
    index += 1;
  }
  return {
    keep: readKeepSource(
      values.get("--feed"),
      values.get("--channel-dir"),
      values.get("--keep-segment"),
    ),
    keepNewest: readNonNegativeNumber(values, "--keep-newest", 0, true),
    graceHours: readNonNegativeNumber(
      values,
      "--grace-hours",
      DEFAULT_GRACE_HOURS,
      false,
    ),
    dryRun,
  };
}

function readKeepSource(
  feed: string | undefined,
  channelDir: string | undefined,
  keepSegment: string | undefined,
): KeepSource {
  if (
    feed !== undefined &&
    channelDir === undefined &&
    keepSegment === undefined
  ) {
    if (!feed.includes("/") || feed.endsWith("/")) {
      throw new Error("--feed must be <channel folder>/<feed file>");
    }
    return { kind: "feed", feed };
  }
  if (
    feed === undefined &&
    channelDir !== undefined &&
    keepSegment !== undefined
  ) {
    if (channelDir.endsWith("/") || keepSegment.includes("/")) {
      throw new Error(
        "--channel-dir must not end with / and --keep-segment must be one folder name",
      );
    }
    return { kind: "segment", channelDir, segment: keepSegment };
  }
  throw new Error(
    "Give either --feed <channel folder>/<feed file>, or --channel-dir <folder> with --keep-segment <version folder>",
  );
}

function readRequiredEnv(name: RequiredEnvVar): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

async function readObjectText(
  client: S3Client,
  bucket: string,
  key: string,
): Promise<string> {
  const response = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  );
  if (response.Body == null) {
    throw new Error(`R2 returned no body for ${key}. Nothing was deleted.`);
  }
  return response.Body.transformToString();
}

async function listObjects(
  client: S3Client,
  bucket: string,
  prefix: string,
): Promise<ListedObject[]> {
  const objects: ListedObject[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );
    for (const entry of page.Contents ?? []) {
      if (entry.Key === undefined || entry.LastModified === undefined) {
        throw new Error(
          `R2 listed an object without a key or date under ${prefix}. Nothing was deleted.`,
        );
      }
      objects.push({ key: entry.Key, lastModified: entry.LastModified });
    }
    continuationToken = undefined;
    if (page.IsTruncated === true) {
      continuationToken = page.NextContinuationToken;
    }
  } while (continuationToken !== undefined);
  return objects;
}

async function deleteKeys(
  client: S3Client,
  bucket: string,
  keys: string[],
): Promise<void> {
  for (let start = 0; start < keys.length; start += DELETE_OBJECTS_MAX_KEYS) {
    const batch = keys.slice(start, start + DELETE_OBJECTS_MAX_KEYS);
    const response = await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
      }),
    );
    const errors = response.Errors ?? [];
    if (errors.length > 0) {
      const details = errors
        .map((error) => `${error.Key ?? "?"}: ${error.Message ?? "unknown"}`)
        .join("; ");
      throw new Error(`R2 refused to delete some objects: ${details}`);
    }
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const bucket = readRequiredEnv("R2_BUCKET");
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${readRequiredEnv("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: readRequiredEnv("R2_ACCESS_KEY_ID"),
      secretAccessKey: readRequiredEnv("R2_SECRET_ACCESS_KEY"),
    },
  });

  const { keep } = options;
  let channelDir: string;
  let keptSegments: string[];
  let keepReason: string;
  if (keep.kind === "feed") {
    channelDir = keep.feed.slice(0, keep.feed.lastIndexOf("/"));
    keptSegments = readFeedVersionSegments(
      await readObjectText(client, bucket, keep.feed),
    );
    keepReason = `live feed ${keep.feed}`;
  } else {
    channelDir = keep.channelDir;
    keptSegments = [keep.segment];
    keepReason = "the build this run uploaded";
  }
  const plan = planChannelPrune({
    channelDir,
    keptSegments,
    keepNewest: options.keepNewest,
    objects: await listObjects(client, bucket, `${channelDir}/`),
    now: new Date(),
    graceMs: options.graceHours * 60 * 60 * 1000,
  });

  console.log(`Keeping ${plan.keptSegments.join(", ")} (${keepReason})`);
  for (const segment of plan.recentSegments) {
    console.log(
      `Keeping ${segment}: written less than ${String(options.graceHours)} hours ago`,
    );
  }
  for (const segment of plan.newestSegments) {
    console.log(
      `Keeping ${segment}: one of the ${String(options.keepNewest)} newest older builds`,
    );
  }
  if (plan.deleteKeys.length === 0) {
    console.log(`Nothing to delete under ${channelDir}/`);
    return;
  }
  for (const key of plan.deleteKeys) {
    console.log(`${options.dryRun ? "Would delete" : "Deleting"} ${key}`);
  }
  if (options.dryRun) return;
  await deleteKeys(client, bucket, plan.deleteKeys);
  console.log(
    `Deleted ${String(plan.deleteKeys.length)} object(s) in ${String(plan.staleSegments.length)} replaced version folder(s) under ${channelDir}/`,
  );
}

if (
  typeof require !== "undefined" &&
  typeof module !== "undefined" &&
  require.main === module
) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
