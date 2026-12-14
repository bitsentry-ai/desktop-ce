import type { JsonObject } from "../../shared/json";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

// The first-party plugin index. v1 has no versioning: install fetches the
// latest, and only the latest exists. The index is a YAML file in Cloudflare
// R2, while public plugin artifacts are served from the approved Desktop CE
// GitHub Release. Override the index URL with BITSENTRY_PLUGIN_INDEX_URL (it
// must stay on the first-party R2 origin).
const DEFAULT_PLUGIN_INDEX_URL = "https://plugins.bitsentry.ai/index.yaml";
const DEFAULT_PLUGIN_INDEX_ORIGIN = new URL(
  DEFAULT_PLUGIN_INDEX_URL,
).origin;
const FIRST_PARTY_PLUGIN_RELEASE_ORIGIN = "https://github.com";
const FIRST_PARTY_PLUGIN_RELEASE_PATH =
  /^\/bitsentry-ai\/desktop-ce\/releases\/download\/[^/]+\/[^/]+\.plugin\.js$/;

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;

export type PluginIndexEntry = {
  name: string;
  artifactUrl: string;
  description?: string;
  sha256?: string;
};

export type PluginInstallArtifactResult = {
  pluginId: string;
  installedPath: string;
  extractedEntryPath: string;
};

export type PluginInstallRuntime<
  TResult extends PluginInstallArtifactResult = PluginInstallArtifactResult,
> = {
  installFromArtifact(input: {
    artifactBase64: string;
    installRoot?: string;
  }): Promise<TResult>;
};

function isRemoteUrl(source: string): boolean {
  return source.startsWith("http://") || source.startsWith("https://");
}

export function assertFirstPartyRemoteUrl(source: string, label: string): void {
  if (!isRemoteUrl(source)) {
    return;
  }

  const parsed = new URL(source);
  const isFirstPartyIndex = parsed.origin === DEFAULT_PLUGIN_INDEX_ORIGIN;
  const isApprovedReleaseArtifact =
    label === "artifacts" &&
    parsed.origin === FIRST_PARTY_PLUGIN_RELEASE_ORIGIN &&
    parsed.search === "" &&
    parsed.hash === "" &&
    FIRST_PARTY_PLUGIN_RELEASE_PATH.test(parsed.pathname);
  if (!isFirstPartyIndex && !isApprovedReleaseArtifact) {
    throw new Error(
      `Remote plugin ${label} must use the first-party R2 origin ${DEFAULT_PLUGIN_INDEX_ORIGIN} or the approved Desktop CE GitHub release path`,
    );
  }
}

function resolvePluginIndexUrl(explicit?: string): string {
  const configured = explicit ?? process.env.BITSENTRY_PLUGIN_INDEX_URL;
  if (
    configured !== undefined &&
    configured.trim().length > 0 &&
    configured !== "true"
  ) {
    const indexUrl = configured.trim();
    assertFirstPartyRemoteUrl(indexUrl, "indexes");
    return indexUrl;
  }

  return DEFAULT_PLUGIN_INDEX_URL;
}

async function readTextSource(source: string): Promise<string> {
  if (isRemoteUrl(source)) {
    const response = await fetch(source);
    if (!response.ok) {
      throw new Error(
        `Failed to download plugin index (${String(response.status)} ${response.statusText})`,
      );
    }

    return response.text();
  }

  if (source.startsWith("file://")) {
    return readFile(fileURLToPath(source), "utf-8");
  }

  return readFile(path.resolve(source), "utf-8");
}

async function readBinarySource(source: string): Promise<Buffer> {
  if (isRemoteUrl(source)) {
    const response = await fetch(source);
    if (!response.ok) {
      throw new Error(
        `Failed to download plugin artifact (${String(response.status)} ${response.statusText})`,
      );
    }

    return Buffer.from(await response.arrayBuffer());
  }

  if (source.startsWith("file://")) {
    return readFile(fileURLToPath(source));
  }

  return readFile(path.resolve(source));
}

function sourceRelativeUrl(source: string, relativeUrl: string): string {
  if (isRemoteUrl(relativeUrl)) {
    return relativeUrl;
  }

  if (isRemoteUrl(source)) {
    return new URL(relativeUrl, source).toString();
  }

  if (source.startsWith("file://")) {
    return path.resolve(path.dirname(fileURLToPath(source)), relativeUrl);
  }

  return path.resolve(path.dirname(path.resolve(source)), relativeUrl);
}

function readIndexEntryRecord(value: unknown): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return value as JsonObject;
}

function readIndexEntryName(
  fallbackName: string,
  record: JsonObject,
): string {
  const entryName = record.name;
  if (typeof entryName === "string" && entryName.trim().length > 0) {
    return entryName.trim();
  }

  const entryId = record.id;
  if (typeof entryId === "string" && entryId.trim().length > 0) {
    return entryId.trim();
  }

  return fallbackName;
}

function readIndexEntryDescription(
  record: JsonObject,
): string | undefined {
  const description = record.description;
  if (typeof description !== "string") {
    return undefined;
  }

  const normalized = description.trim();
  if (normalized.length === 0) {
    return undefined;
  }

  return normalized;
}

function pluginIndexEntryList(entry: PluginIndexEntry | null): PluginIndexEntry[] {
  if (entry === null) {
    return [];
  }

  return [entry];
}

function readIndexEntrySha256(
  pluginName: string,
  record: JsonObject,
): string | undefined {
  if (!("sha256" in record) || record.sha256 === undefined) {
    return undefined;
  }

  if (typeof record.sha256 !== "string") {
    throw new Error(
      `Invalid sha256 checksum for plugin "${pluginName}" in plugin index`,
    );
  }

  const normalized = record.sha256.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(normalized)) {
    throw new Error(
      `Invalid sha256 checksum for plugin "${pluginName}" in plugin index`,
    );
  }

  return normalized;
}

function verifyPluginArtifactSha256(
  artifact: Buffer,
  expectedSha256: string,
  pluginName: string,
): void {
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(normalizedExpected)) {
    throw new Error(
      `Invalid sha256 checksum for plugin "${pluginName}" in plugin index`,
    );
  }

  const actual = createHash("sha256").update(artifact).digest("hex");
  if (!timingSafeEqual(Buffer.from(actual, "utf8"), Buffer.from(normalizedExpected, "utf8"))) {
    throw new Error(
      `Plugin "${pluginName}" artifact SHA-256 mismatch (expected ${normalizedExpected}, got ${actual}). Refusing to install.`,
    );
  }
}

function parsePluginIndexEntry(
  name: string,
  value: unknown,
): PluginIndexEntry | null {
  const record = readIndexEntryRecord(value);
  if ("version" in record || "versions" in record) {
    throw new Error("Plugin index must not include version fields in v1");
  }

  const artifactUrl = record.artifactUrl ?? record.artifact_url ?? record.url;
  if (typeof artifactUrl !== "string" || artifactUrl.trim().length === 0) {
    return null;
  }

  const entryName = readIndexEntryName(name, record);
  const sha256 = readIndexEntrySha256(entryName, record);
  return {
    name: entryName,
    artifactUrl: artifactUrl.trim(),
    description: readIndexEntryDescription(record),
    ...(sha256 === undefined ? {} : { sha256 }),
  };
}

function parsePluginIndex(raw: string): PluginIndexEntry[] {
  const parsed = parseYaml(raw) as unknown;
  const root = readIndexEntryRecord(parsed);
  if ("version" in root || "versions" in root) {
    throw new Error("Plugin index must not include version fields in v1");
  }

  const plugins = root.plugins;
  if (Array.isArray(plugins)) {
    return plugins.flatMap((entry) => {
      const parsedEntry = parsePluginIndexEntry("", entry);
      return pluginIndexEntryList(parsedEntry);
    });
  }

  const pluginRecord = readIndexEntryRecord(plugins);
  return Object.entries(pluginRecord).flatMap(([name, entry]) => {
    const parsedEntry = parsePluginIndexEntry(name, entry);
    return pluginIndexEntryList(parsedEntry);
  });
}

export async function fetchPluginIndex(explicitUrl?: string): Promise<{
  entries: PluginIndexEntry[];
  indexUrl: string;
}> {
  const indexUrl = resolvePluginIndexUrl(explicitUrl);
  const raw = await readTextSource(indexUrl);
  const entries = parsePluginIndex(raw);
  for (const entry of entries) {
    assertFirstPartyRemoteUrl(
      sourceRelativeUrl(indexUrl, entry.artifactUrl),
      "artifacts",
    );
  }

  return { entries, indexUrl };
}

async function resolvePluginIndexEntry(
  name: string,
  explicitUrl?: string,
): Promise<{ entry: PluginIndexEntry; indexUrl: string }> {
  const index = await fetchPluginIndex(explicitUrl);
  const entry = index.entries.find((candidate) => candidate.name === name);
  if (entry === undefined) {
    throw new Error(`Plugin "${name}" was not found in the first-party index`);
  }

  return { entry, indexUrl: index.indexUrl };
}

export type InstallPluginFromIndexResult<
  TResult extends PluginInstallArtifactResult = PluginInstallArtifactResult,
> = TResult & {
  name: string;
  indexUrl: string;
  artifactUrl: string;
};

export async function installPluginFromIndex<
  TResult extends PluginInstallArtifactResult = PluginInstallArtifactResult,
>(options: {
  runtime: PluginInstallRuntime<TResult>;
  name: string;
  indexUrl?: string;
  installRoot?: string;
}): Promise<InstallPluginFromIndexResult<TResult>> {
  const { entry, indexUrl } = await resolvePluginIndexEntry(
    options.name,
    options.indexUrl,
  );
  const artifactUrl = sourceRelativeUrl(indexUrl, entry.artifactUrl);
  if (entry.sha256 === undefined && (isRemoteUrl(indexUrl) || isRemoteUrl(artifactUrl))) {
    throw new Error(
      `Plugin "${entry.name}" in remote index is missing a sha256 checksum. Refusing to install.`,
    );
  }
  const artifact = await readBinarySource(artifactUrl);
  if (entry.sha256 !== undefined) {
    verifyPluginArtifactSha256(artifact, entry.sha256, entry.name);
  }
  const result = await options.runtime.installFromArtifact({
    artifactBase64: artifact.toString("base64"),
    installRoot: options.installRoot,
  });

  return { ...result, name: entry.name, indexUrl, artifactUrl };
}
