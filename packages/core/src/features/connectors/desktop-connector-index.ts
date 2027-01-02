import type { JsonObject } from "../../shared/json";
import { asRecord } from "../../shared/values";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

// The first-party connector index. v1 has no versioning: install fetches the
// latest, and only the latest exists. The index is a YAML file in Cloudflare
// R2, while each connector's file is served from the GitHub releases of its own
// repository. Override the index URL with BITSENTRY_CONNECTOR_INDEX_URL (it
// must stay on the first-party R2 origin).
const DEFAULT_CONNECTOR_INDEX_URL = "https://downloads.bitsentry.ai/connectors/index.yaml";
const DEFAULT_CONNECTOR_INDEX_ORIGIN = new URL(
  DEFAULT_CONNECTOR_INDEX_URL,
).origin;
const FIRST_PARTY_CONNECTOR_RELEASE_ORIGIN = "https://github.com";
const FIRST_PARTY_CONNECTOR_RELEASE_PATH =
  /^\/bitsentry-ai\/bitsentry-connector-([a-z0-9-]+)\/releases\/download\/[^/]+\/\1\.connector\.js$/;

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;

export type ConnectorIndexEntry = {
  name: string;
  artifactUrl: string;
  description?: string;
  sha256?: string;
};

export type ConnectorInstallArtifactResult = {
  connectorId: string;
  installedPath: string;
  extractedEntryPath: string;
};

export type ConnectorInstallRuntime<
  TResult extends ConnectorInstallArtifactResult = ConnectorInstallArtifactResult,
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
  const isFirstPartyIndex = parsed.origin === DEFAULT_CONNECTOR_INDEX_ORIGIN;
  const isApprovedReleaseArtifact =
    label === "artifacts" &&
    parsed.origin === FIRST_PARTY_CONNECTOR_RELEASE_ORIGIN &&
    parsed.search === "" &&
    parsed.hash === "" &&
    FIRST_PARTY_CONNECTOR_RELEASE_PATH.test(parsed.pathname);
  if (!isFirstPartyIndex && !isApprovedReleaseArtifact) {
    throw new Error(
      `Remote connector ${label} must use the first-party R2 origin ${DEFAULT_CONNECTOR_INDEX_ORIGIN} or the connector's own BitSentry GitHub release`,
    );
  }
}

function resolveConnectorIndexUrl(explicit?: string): string {
  const configured = explicit ?? process.env.BITSENTRY_CONNECTOR_INDEX_URL;
  if (
    configured !== undefined &&
    configured.trim().length > 0 &&
    configured !== "true"
  ) {
    const indexUrl = configured.trim();
    assertFirstPartyRemoteUrl(indexUrl, "indexes");
    return indexUrl;
  }

  return DEFAULT_CONNECTOR_INDEX_URL;
}

async function readTextSource(source: string): Promise<string> {
  if (isRemoteUrl(source)) {
    const response = await fetch(source);
    if (!response.ok) {
      throw new Error(
        `Failed to download connector index (${String(response.status)} ${response.statusText})`,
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
        `Failed to download connector artifact (${String(response.status)} ${response.statusText})`,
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

function readIndexEntrySha256(
  connectorName: string,
  record: JsonObject,
): string | undefined {
  if (!("sha256" in record) || record.sha256 === undefined) {
    return undefined;
  }

  if (typeof record.sha256 !== "string") {
    throw new Error(
      `Invalid sha256 checksum for connector "${connectorName}" in connector index`,
    );
  }

  const normalized = record.sha256.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(normalized)) {
    throw new Error(
      `Invalid sha256 checksum for connector "${connectorName}" in connector index`,
    );
  }

  return normalized;
}

function verifyConnectorArtifactSha256(
  artifact: Buffer,
  expectedSha256: string,
  connectorName: string,
): void {
  const actual = createHash("sha256").update(artifact).digest("hex");
  if (actual !== expectedSha256) {
    throw new Error(
      `Connector "${connectorName}" artifact SHA-256 mismatch (expected ${expectedSha256}, got ${actual}). Refusing to install.`,
    );
  }
}

function parseConnectorIndexEntry(
  name: string,
  value: unknown,
): ConnectorIndexEntry | null {
  const record = asRecord(value);
  if ("version" in record || "versions" in record) {
    throw new Error("Connector index must not include version fields in v1");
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

function parseConnectorIndex(raw: string): ConnectorIndexEntry[] {
  const parsed = parseYaml(raw) as unknown;
  const root = asRecord(parsed);
  if ("version" in root || "versions" in root) {
    throw new Error("Connector index must not include version fields in v1");
  }

  const connectors = root.connectors;
  if (Array.isArray(connectors)) {
    return connectors.flatMap((entry) => parseConnectorIndexEntry("", entry) ?? []);
  }

  const connectorRecord = asRecord(connectors);
  return Object.entries(connectorRecord).flatMap(([name, entry]) => parseConnectorIndexEntry(name, entry) ?? []);
}

export async function fetchConnectorIndex(explicitUrl?: string): Promise<{
  entries: ConnectorIndexEntry[];
  indexUrl: string;
}> {
  const indexUrl = resolveConnectorIndexUrl(explicitUrl);
  const raw = await readTextSource(indexUrl);
  const entries = parseConnectorIndex(raw);
  for (const entry of entries) {
    assertFirstPartyRemoteUrl(
      sourceRelativeUrl(indexUrl, entry.artifactUrl),
      "artifacts",
    );
  }

  return { entries, indexUrl };
}

async function resolveConnectorIndexEntry(
  name: string,
  explicitUrl?: string,
): Promise<{ entry: ConnectorIndexEntry; indexUrl: string }> {
  const index = await fetchConnectorIndex(explicitUrl);
  const entry = index.entries.find((candidate) => candidate.name === name);
  if (entry === undefined) {
    throw new Error(`Connector "${name}" was not found in the first-party index`);
  }

  return { entry, indexUrl: index.indexUrl };
}

export type InstallConnectorFromIndexResult<
  TResult extends ConnectorInstallArtifactResult = ConnectorInstallArtifactResult,
> = TResult & {
  name: string;
  indexUrl: string;
  artifactUrl: string;
};

export async function installConnectorFromIndex<
  TResult extends ConnectorInstallArtifactResult = ConnectorInstallArtifactResult,
>(options: {
  runtime: ConnectorInstallRuntime<TResult>;
  name: string;
  indexUrl?: string;
  installRoot?: string;
}): Promise<InstallConnectorFromIndexResult<TResult>> {
  const { entry, indexUrl } = await resolveConnectorIndexEntry(
    options.name,
    options.indexUrl,
  );
  const artifactUrl = sourceRelativeUrl(indexUrl, entry.artifactUrl);
  if (entry.sha256 === undefined && (isRemoteUrl(indexUrl) || isRemoteUrl(artifactUrl))) {
    throw new Error(
      `Connector "${entry.name}" in remote index is missing a sha256 checksum. Refusing to install.`,
    );
  }
  const artifact = await readBinarySource(artifactUrl);
  if (entry.sha256 !== undefined) {
    verifyConnectorArtifactSha256(artifact, entry.sha256, entry.name);
  }
  const result = await options.runtime.installFromArtifact({
    artifactBase64: artifact.toString("base64"),
    installRoot: options.installRoot,
  });

  return { ...result, name: entry.name, indexUrl, artifactUrl };
}
