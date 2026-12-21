import { isJsonObject, type JsonInputObject, type JsonObject } from "../../shared/json";
import type {
  DesktopPluginDataSourceRecord,
  DesktopPluginRuntimeService,
} from "../plugins";
import type {
  ErrorSource,
  ErrorSourceConfiguration,
} from "./desktop-error-sources.types";

export function readOptionalString(value: unknown): string | null {
  if (typeof value === "string") {
    const normalized = value.trim();
    if (normalized.length > 0) return normalized;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

export function readConfiguredStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length > 0) result.push(trimmed);
  }
  return result;
}

function readPluginIndexPattern(
  configuration: ErrorSourceConfiguration,
): string | undefined {
  const indexPatterns = readConfiguredStringArray(configuration.indexPatterns);
  return indexPatterns.length > 0 ? indexPatterns.join(",") : undefined;
}

export function readSourcePluginId(source: ErrorSource): string {
  const pluginId = source.additionalMetadata?.pluginId;
  if (typeof pluginId === "string" && pluginId.trim().length > 0) {
    return pluginId.trim();
  }
  return source.sourceType;
}

function pluginSourceRecord(
  source: ErrorSource,
): DesktopPluginDataSourceRecord {
  return {
    id: source.id,
    sourceType: source.sourceType,
    name: source.name,
    accessTokenRef: source.accessTokenRef,
    refreshTokenRef: source.refreshTokenRef,
    expiresAt: source.expiresAt,
    grantedScopes: source.grantedScopes,
    configuration: { ...source.configuration },
  };
}

export function buildPluginAuthFromSource(
  source: ErrorSource,
  pluginRuntime: DesktopPluginRuntimeService,
): Promise<JsonInputObject> {
  return pluginRuntime.buildErrorSourceAuth({
    pluginId: readSourcePluginId(source),
    source: pluginSourceRecord(source),
  });
}

export function buildGenericPluginQueryInput(args: {
  source: ErrorSource;
  query: string;
  limit: number;
  cursor?: string;
  since?: string;
  until?: string;
}): JsonObject {
  const { source, query, limit, cursor, since, until } = args;
  const input: JsonObject = {
    query,
    limit,
    sourceId: source.id,
    sourceName: source.name,
    sourceType: source.sourceType,
  };

  const orgSlug = readOptionalString(source.configuration.orgSlug);
  if (orgSlug !== null) input.orgSlug = orgSlug;

  const projectIds = readConfiguredStringArray(source.configuration.projectIds);
  if (projectIds.length > 0) input.projectIds = projectIds;

  const projectSlugs = readConfiguredStringArray(source.configuration.projectSlugs);
  if (projectSlugs.length > 0) input.projectSlugs = projectSlugs;

  const indexPattern = readPluginIndexPattern(source.configuration);
  if (indexPattern !== undefined) input.indexPattern = indexPattern;

  if (cursor !== undefined && cursor.length > 0) input.cursor = cursor;
  if (since !== undefined) input.since = since;
  if (until !== undefined) input.until = until;

  return input;
}

export function readPluginIssueBatch(data: unknown): {
  issues: unknown[];
  hasMore: boolean;
  nextCursor?: string;
} | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as { issues?: unknown; hasMore?: unknown; nextCursor?: unknown };
  if (!Array.isArray(record.issues)) return null;
  const nextCursor = readOptionalString(record.nextCursor);
  const page = { issues: record.issues, hasMore: record.hasMore === true };
  return nextCursor !== null ? { ...page, nextCursor } : page;
}

export function readValidatedPluginIssueBatch(data: unknown): {
  issues: JsonObject[];
  hasMore: boolean;
  nextCursor?: string;
} | null {
  const page = readPluginIssueBatch(data);
  if (page === null) return null;
  const issues = page.issues.filter((item): item is JsonObject => isJsonObject(item));
  const validated = { issues, hasMore: page.hasMore };
  return page.nextCursor !== undefined ? { ...validated, nextCursor: page.nextCursor } : validated;
}

export function readPluginEventBatch(data: unknown): {
  events: JsonObject[];
  hasMore: boolean;
  nextCursor?: string;
} | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as { events?: unknown; hasMore?: unknown; nextCursor?: unknown };
  if (!Array.isArray(record.events)) return null;
  const events = record.events.filter((item): item is JsonObject => isJsonObject(item));
  const nextCursor = readOptionalString(record.nextCursor);
  const page = { events, hasMore: record.hasMore === true };
  return nextCursor !== null ? { ...page, nextCursor } : page;
}
