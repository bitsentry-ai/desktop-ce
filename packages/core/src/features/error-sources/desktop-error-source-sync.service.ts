import { jsonObjectSchema } from "../../shared/json";
import type { JsonInputObject, JsonObject } from "../../shared/json";
import log from "electron-log";
import { SqliteErrorEventsRepositoryAdapter } from "./desktop-sqlite-error-events.adapter";
import { SqliteErrorIssuesRepositoryAdapter } from "./desktop-sqlite-error-issues.adapter";
import { SqliteErrorSourcesRepositoryAdapter } from "./desktop-sqlite-error-sources.adapter";
import type {
  ErrorIssue,
  ErrorSource,
  LogLevelThreshold,
} from "./desktop-error-sources.types";
import { createDesktopNodePluginRuntimeService } from "../plugins/node";
import type {
  DesktopPluginDataSourceRecord,
  DesktopPluginRuntimeService,
} from "../plugins";
import {
  hasErrorSourceProviderAction,
  resolveErrorSourceProviderActionId,
} from "./desktop-plugin-error-source-actions";
import { refreshSourceAccessToken } from "./refresh-source-access-token";
import {
  resolveErrorSourceCredentials,
  type ErrorSourceCredentialsStore,
} from "./resolve-error-source-credentials";

type ExternalPayloadRecord = JsonObject;

const externalPayloadRecordSchema = jsonObjectSchema;

type ErrorSourcesRepository = Pick<
  SqliteErrorSourcesRepositoryAdapter,
  "findById" | "findSyncEnabled" | "update" | "updateSyncStatus"
>;
type ErrorIssuesRepository = Pick<SqliteErrorIssuesRepositoryAdapter, "upsert">;
type ErrorEventsRepository = Pick<SqliteErrorEventsRepositoryAdapter, "upsert">;

interface CustomPluginSyncCapabilities {
  issueAction: "listIssues" | "queryIssues";
  hasListIssueEvents: boolean;
}

interface CustomPluginIssueContext {
  issue: ErrorIssue;
  externalIssueId: string;
  title: string;
  tags: JsonObject;
  lastSeen: string;
}

const MAX_GENERIC_PLUGIN_ISSUE_PAGES = 10;
const MAX_GENERIC_PLUGIN_ISSUES_PER_PAGE = 100;
const MAX_GENERIC_PLUGIN_EVENT_PAGES_PER_ISSUE = 10;
const ISSUE_EVENT_SYNC_CONCURRENCY = 6;
const POSTHOG_SYNC_LOOKBACK_MS = 60 * 60 * 1000;
const SENTRY_INITIAL_SYNC_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const GENERIC_PLUGIN_INITIAL_SYNC_LOOKBACK_MS = 24 * 60 * 60 * 1000;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<R>,
  onFirstFailure: () => void,
): Promise<R[]> {
  const results: R[] = [];
  const errors: unknown[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (errors.length === 0 && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await run(items[index]);
      } catch (error) {
        if (errors.push(error) === 1) onFirstFailure();
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker),
  );
  if (errors.length > 0) throw errors[0];
  return results;
}

function readRecord(value: unknown): ExternalPayloadRecord | null {
  const parsed = externalPayloadRecordSchema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }

  return null;
}

function readRecordArray(value: unknown): ExternalPayloadRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((item) => {
    const record = readRecord(item);
    if (record === null) {
      return [];
    }

    return [record];
  });
}

function readOptionalString(value: unknown): string | null {
  if (typeof value === "string") {
    const normalized = value.trim();
    if (normalized.length > 0) {
      return normalized;
    }
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  return null;
}

function readRecordString(
  record: ExternalPayloadRecord | null,
  key: string,
): string | null {
  if (record === null) {
    return null;
  }

  return readOptionalString(record[key]);
}

function formatElapsedMs(startMs: number): string {
  return String(Date.now() - startMs);
}

function addIssueTag(output: JsonObject, tag: unknown): void {
  if (Array.isArray(tag) && tag.length >= 2) {
    const key = readOptionalString(tag[0]);
    if (key !== null) output[key] = tag[1];
    return;
  }
  const tagRecord = readRecord(tag);
  if (tagRecord === null) return;
  const key = readOptionalString(tagRecord.key);
  if (key !== null) output[key] = tagRecord.value;
}

function addIssueTagRecord(output: JsonObject, tags: unknown): void {
  const tagsRecord = readRecord(tags);
  if (tagsRecord === null) return;
  for (const [key, value] of Object.entries(tagsRecord)) {
    const normalizedKey = key.trim();
    if (normalizedKey.length > 0) output[normalizedKey] = value;
  }
}

function parseIssueTags(tags: unknown) {
  const output: JsonObject = {};

  if (Array.isArray(tags)) {
    for (const tag of tags) addIssueTag(output, tag);
    return output;
  }

  addIssueTagRecord(output, tags);

  return output;
}

function extractTagValue(
  tags: JsonObject,
  tagKey: string,
): string | null {
  const value = tags[tagKey];
  if (value == null) return null;
  return readOptionalString(value);
}

function extractException(event: ExternalPayloadRecord) {
  const entries = readRecordArray(event.entries);
  const exceptionEntry = entries.find((entry) => entry.type === "exception");
  let exceptionDataInput: unknown;
  if (exceptionEntry !== undefined) {
    exceptionDataInput = exceptionEntry.data;
  }
  const exceptionData = readRecord(exceptionDataInput);

  let valuesInput: unknown;
  if (exceptionData !== null) {
    valuesInput = exceptionData.values;
  }
  const values = readRecordArray(valuesInput);
  const first = values[0];

  let stacktraceInput: unknown;
  if (first !== undefined) {
    stacktraceInput = first.stacktrace;
  }
  const stacktrace = readRecord(stacktraceInput);

  let framesInput: unknown;
  if (stacktrace !== null) {
    framesInput = stacktrace.frames;
  }
  const frames = readRecordArray(framesInput);

  let exceptionTypeInput: unknown;
  let exceptionValueInput: unknown;
  let mechanismInput: unknown;
  if (first !== undefined) {
    exceptionTypeInput = first.type;
    exceptionValueInput = first.value;
    mechanismInput = first.mechanism;
  }

  return {
    exceptionType: readOptionalString(exceptionTypeInput),
    exceptionValue: readOptionalString(exceptionValueInput),
    stacktrace,
    inAppFrames: frames.filter(
      (frame) => frame.inApp === true || frame.in_app === true,
    ),
    mechanism: readRecord(mechanismInput),
  };
}

function extractBreadcrumbs(
  event: ExternalPayloadRecord,
): Array<JsonObject> {
  const entries = readRecordArray(event.entries);
  const breadcrumbsEntry = entries.find(
    (entry) => entry.type === "breadcrumbs",
  );
  const breadcrumbsData = readRecord(breadcrumbsEntry?.data);
  const topLevelBreadcrumbs = readRecord(event.breadcrumbs);
  const valuesFromEntries = readRecordArray(breadcrumbsData?.values);
  if (valuesFromEntries.length > 0) {
    return valuesFromEntries;
  }

  return readRecordArray(topLevelBreadcrumbs?.values);
}

function mergeContextsWithBreadcrumbs(
  contexts: JsonObject | null,
  breadcrumbs: Array<JsonObject>,
): JsonObject | null {
  if (breadcrumbs.length === 0) {
    return contexts;
  }
  let next: JsonObject = {};
  if (contexts !== null) {
    next = { ...contexts };
  }
  next.__breadcrumbs = breadcrumbs;
  return next;
}

function toIsoOrNow(value: unknown): string {
  const raw = readOptionalString(value) ?? "";
  const parsed = new Date(raw);
  if (Number.isFinite(parsed.getTime())) {
    return parsed.toISOString();
  }
  return new Date().toISOString();
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function readPluginIndexPattern(source: ErrorSource): string | undefined {
  const indexPatterns = readStringArray(source.configuration.indexPatterns);
  if (indexPatterns.length > 0) {
    return indexPatterns.join(",");
  }

  return undefined;
}

function readSourcePluginId(source: ErrorSource): string {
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

function buildPluginAuthFromSource(
  source: ErrorSource,
  pluginRuntime: DesktopPluginRuntimeService,
): Promise<JsonInputObject> {
  const pluginId = readSourcePluginId(source);
  return pluginRuntime.buildErrorSourceAuth({
    pluginId,
    source: pluginSourceRecord(source),
  });
}

function buildGenericPluginSyncInput(args: {
  source: ErrorSource;
  query: string;
  limit: number;
  cursor?: string;
  since?: string;
  until?: string;
}) {
  const { source, query, limit, cursor, since, until } = args;
  const input: JsonObject = {
    query,
    limit,
    sourceId: source.id,
    sourceName: source.name,
    sourceType: source.sourceType,
  };

  const orgSlug = readOptionalString(source.configuration.orgSlug);
  if (orgSlug !== null) {
    input.orgSlug = orgSlug;
  }

  const projectIds = readStringArray(source.configuration.projectIds);
  if (projectIds.length > 0) {
    input.projectIds = projectIds;
  }

  const projectSlugs = readStringArray(source.configuration.projectSlugs);
  if (projectSlugs.length > 0) {
    input.projectSlugs = projectSlugs;
  }

  const indexPattern = readPluginIndexPattern(source);
  if (indexPattern !== undefined) {
    input.indexPattern = indexPattern;
  }

  if (cursor !== undefined && cursor.length > 0) {
    input.cursor = cursor;
  }
  if (since !== undefined) {
    input.since = since;
  }
  if (until !== undefined) {
    input.until = until;
  }

  return input;
}

function readPluginIssueBatch(data: unknown): {
  issues: ExternalPayloadRecord[];
  hasMore: boolean;
  nextCursor?: string;
} | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }

  const rawIssues = (data as { issues?: unknown }).issues;
  if (!Array.isArray(rawIssues)) {
    return null;
  }

  const issues = readRecordArray(rawIssues);
  const nextCursor = readOptionalString(
    (data as { nextCursor?: unknown }).nextCursor,
  );

  const page = {
    issues,
    hasMore: (data as { hasMore?: unknown }).hasMore === true,
  };
  if (nextCursor !== null) {
    return {
      ...page,
      nextCursor,
    };
  }

  return page;
}

function readPluginEventBatch(data: unknown): {
  events: ExternalPayloadRecord[];
  hasMore: boolean;
  nextCursor?: string;
} | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }

  const rawEvents = (data as { events?: unknown }).events;
  if (!Array.isArray(rawEvents)) {
    return null;
  }

  const events = readRecordArray(rawEvents);
  const nextCursor = readOptionalString(
    (data as { nextCursor?: unknown }).nextCursor,
  );

  const page = {
    events,
    hasMore: (data as { hasMore?: unknown }).hasMore === true,
  };
  if (nextCursor !== null) {
    return {
      ...page,
      nextCursor,
    };
  }

  return page;
}

function readPluginExternalId(record: ExternalPayloadRecord): string | null {
  return (
    readOptionalString(record.externalIssueId) ??
    readOptionalString(record.issueId) ??
    readOptionalString(record.externalEventId) ??
    readOptionalString(record.eventID) ??
    readOptionalString(record.event_id) ??
    readOptionalString(record.eventId) ??
    readOptionalString(record.id)
  );
}

function readCustomPluginSyncSince(source: ErrorSource): string | undefined {
  if (source.lastSyncAt === null) {
    if (source.sourceType === "sentry") {
      return new Date(Date.now() - SENTRY_INITIAL_SYNC_LOOKBACK_MS).toISOString();
    }

    return new Date(Date.now() - GENERIC_PLUGIN_INITIAL_SYNC_LOOKBACK_MS).toISOString();
  }

  if (source.sourceType !== "posthog") {
    return source.lastSyncAt;
  }

  const timestamp = new Date(source.lastSyncAt).getTime();
  if (!Number.isFinite(timestamp)) {
    return source.lastSyncAt;
  }

  return new Date(timestamp - POSTHOG_SYNC_LOOKBACK_MS).toISOString();
}

function readPluginProjectIdentifier(
  record: ExternalPayloadRecord,
): string | null {
  const direct =
    readOptionalString(record.projectIdentifier) ??
    readOptionalString(record.projectId) ??
    readOptionalString(record.projectSlug);
  if (direct !== null) {
    return direct;
  }

  const project = readRecord(record.project);
  return (
    readOptionalString(project?.slug) ??
    readOptionalString(project?.name) ??
    readOptionalString(project?.id)
  );
}

function readPluginRelease(record: ExternalPayloadRecord): string | null {
  const direct = readOptionalString(record.release);
  if (direct !== null) {
    return direct;
  }

  return readRecordString(readRecord(record.release), "version");
}

function readPluginNumericCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }

  if (typeof value === "string" && value.trim().length > 0) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return Math.trunc(numeric);
    }
  }

  return null;
}

function readPluginBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") {
    return value;
  }

  return null;
}

function readPluginIssueTimestamp(
  record: ExternalPayloadRecord,
  fallback: string,
): string {
  return toIsoOrNow(
    record.firstSeen ??
      record.first_seen ??
      record.lastSeen ??
      record.last_seen ??
      record.timestamp ??
      record.dateCreated ??
      record.createdAt ??
      fallback,
  );
}

function readPluginEventTimestamp(
  record: ExternalPayloadRecord,
  fallback: string,
): string {
  return toIsoOrNow(
    record.timestamp ??
      record.dateCreated ??
      record.createdAt ??
      record.receivedAt ??
      record.lastSeen ??
      record.last_seen ??
      fallback,
  );
}

function severityRank(level: string | null): number {
  const normalized = (level ?? "").trim().toLowerCase();
  if (normalized === "fatal") return 50;
  if (normalized === "error") return 40;
  if (normalized === "warning" || normalized === "warn") return 30;
  if (normalized === "info") return 20;
  if (normalized === "debug") return 10;
  return 20;
}

function shouldIngestByThreshold(
  level: string | null,
  threshold: LogLevelThreshold,
): boolean {
  return severityRank(level) >= severityRank(threshold);
}

export class ErrorSourceSyncService {
  constructor(
    private readonly sourcesRepository: ErrorSourcesRepository,
    private readonly issuesRepository: ErrorIssuesRepository,
    private readonly eventsRepository: ErrorEventsRepository,
    private readonly pluginRuntime: DesktopPluginRuntimeService = createDesktopNodePluginRuntimeService(),
    private readonly credentialsStore?: ErrorSourceCredentialsStore,
  ) {}

  async syncSourceById(
    sourceId: string,
  ): Promise<{ sourceId: string; syncedIssues: number; syncedEvents: number }> {
    const source = await this.sourcesRepository.findById(sourceId);
    if (source === null) {
      throw new Error(`Error source ${sourceId} not found`);
    }
    return this.syncSource(source);
  }

  /** Syncs every enabled source; once `signal` aborts no new source or page starts. */
  async syncAllEnabled(signal?: AbortSignal): Promise<
    Array<{
      sourceId: string;
      syncedIssues: number;
      syncedEvents: number;
      error?: string;
    }>
  > {
    const sources = await this.sourcesRepository.findSyncEnabled();
    const results: Array<{
      sourceId: string;
      syncedIssues: number;
      syncedEvents: number;
      error?: string;
    }> = [];

    for (const source of sources) {
      if (signal?.aborted === true) break;
      try {
        const result = await this.syncSource(source, signal);
        results.push(result);
      } catch (error) {
        let message = String(error);
        if (error instanceof Error) {
          message = error.message;
        }
        results.push({
          sourceId: source.id,
          syncedIssues: 0,
          syncedEvents: 0,
          error: message,
        });
      }
    }

    return results;
  }

  private async syncSource(
    source: ErrorSource,
    signal?: AbortSignal,
  ): Promise<{ sourceId: string; syncedIssues: number; syncedEvents: number }> {
    source = await resolveErrorSourceCredentials(source, this.credentialsStore);
    await this.sourcesRepository.updateSyncStatus(source.id, "in_progress");
    const syncStartMs = Date.now();
    log.info("[sync] start", {
      id: source.id,
      type: source.sourceType,
      name: source.name,
      threshold: source.logLevelThreshold,
      lastSyncAt: source.lastSyncAt ?? "never",
    });

    try {
      return await this.syncCustomPluginSource(source, signal);
    } catch (error) {
      let message = String(error);
      if (error instanceof Error) {
        message = error.message;
      }
      log.error("[sync] failed", {
        id: source.id,
        elapsedMs: formatElapsedMs(syncStartMs),
        message,
      });
      await this.sourcesRepository.update({
        id: source.id,
        lastSyncStatus: "failed",
        lastSyncError: message,
      });
      throw error;
    }
  }

  private readCustomPluginSyncCapabilities(
    source: ErrorSource,
    pluginId: string,
  ): CustomPluginSyncCapabilities {
    const plugin = this.pluginRuntime.getPlugin(pluginId);
    if (plugin?.metadata?.dataSource?.sourceType !== source.sourceType) {
      throw new Error(
        `Error source plugin "${pluginId}" does not match source type ${source.sourceType}`,
      );
    }

    const hasListIssues = hasErrorSourceProviderAction(plugin, "listIssues");
    const hasQueryIssues = hasErrorSourceProviderAction(plugin, "queryIssues");
    if (!hasListIssues && !hasQueryIssues) {
      throw new Error(
        `Error source plugin "${pluginId}" does not declare listIssues or queryIssues`,
      );
    }

    let issueAction: "listIssues" | "queryIssues" = "queryIssues";
    if (hasListIssues) {
      issueAction = "listIssues";
    }

    return {
      issueAction,
      hasListIssueEvents: hasErrorSourceProviderAction(
        plugin,
        "listIssueEvents",
      ),
    };
  }

  private async fetchCustomPluginIssuePage(args: {
    source: ErrorSource;
    pluginId: string;
    auth: JsonInputObject;
    issueAction: "listIssues" | "queryIssues";
    cursor: string | undefined;
    since: string | undefined;
    until: string;
    pageCount: number;
    signal: AbortSignal | undefined;
  }) {
    args.signal?.throwIfAborted();
    const pageStartMs = Date.now();
    const result = await this.pluginRuntime.executeAction({
      pluginId: args.pluginId,
      actionId: resolveErrorSourceProviderActionId({
        runtime: this.pluginRuntime,
        pluginId: args.pluginId,
        sourceType: args.source.sourceType,
        action: args.issueAction,
      }),
      auth: args.auth,
      input: buildGenericPluginSyncInput({
        source: args.source,
        query: "*",
        limit: MAX_GENERIC_PLUGIN_ISSUES_PER_PAGE,
        cursor: args.cursor,
        since: args.since,
        until: args.until,
      }),
    }, { signal: args.signal });

    if (!result.ok) {
      throw new Error(
        `Plugin "${args.pluginId}" failed to list issues for source sync: ${result.summary}`,
      );
    }

    const page = readPluginIssueBatch(result.data);
    if (page === null) {
      throw new Error(
        `Plugin "${args.pluginId}" returned an invalid issue batch for source sync`,
      );
    }

    log.info("[sync] pluginListIssues", {
      id: args.source.id,
      page: args.pageCount,
      returned: page.issues.length,
      hasMore: page.hasMore && page.issues.length > 0,
      elapsedMs: formatElapsedMs(pageStartMs),
    });
    return page;
  }

  private async upsertCustomPluginIssue(
    source: ErrorSource,
    issueRecord: ExternalPayloadRecord,
    syncStartedAt: string,
  ): Promise<CustomPluginIssueContext | null> {
    const externalIssueId = readPluginExternalId(issueRecord);
    if (externalIssueId === null) {
      return null;
    }

    const title =
      readOptionalString(issueRecord.title) ??
      readOptionalString(issueRecord.message) ??
      readOptionalString(issueRecord.name) ??
      "Untitled issue";
    const level = readOptionalString(issueRecord.level) ?? "error";
    if (!shouldIngestByThreshold(level, source.logLevelThreshold)) {
      return null;
    }

    const firstSeen = readPluginIssueTimestamp(issueRecord, syncStartedAt);
    const lastSeen = toIsoOrNow(
      issueRecord.lastSeen ??
        issueRecord.last_seen ??
        issueRecord.timestamp ??
        issueRecord.updatedAt ??
        firstSeen,
    );
    const tags = parseIssueTags(issueRecord.tags);
    const issue = await this.issuesRepository.upsert({
      sourceId: source.id,
      externalIssueId,
      externalShortId:
        readOptionalString(issueRecord.shortId) ??
        readOptionalString(issueRecord.externalShortId),
      title,
      culprit: readOptionalString(issueRecord.culprit),
      type: readOptionalString(issueRecord.type),
      metadata: readRecord(issueRecord.metadata),
      projectIdentifier: readPluginProjectIdentifier(issueRecord),
      level,
      status:
        readOptionalString(issueRecord.status) ??
        readOptionalString(issueRecord.state) ??
        "unresolved",
      isUnhandled: readPluginBoolean(issueRecord.isUnhandled),
      firstSeen,
      lastSeen,
      eventCount:
        readPluginNumericCount(issueRecord.eventCount ?? issueRecord.count) ??
        1,
      userCount: readPluginNumericCount(issueRecord.userCount),
      tags,
      environment:
        readOptionalString(issueRecord.environment) ??
        extractTagValue(tags, "environment"),
      release:
        readPluginRelease(issueRecord) ?? extractTagValue(tags, "release"),
      platform: readOptionalString(issueRecord.platform) ?? source.sourceType,
      additionalMetadata: issueRecord,
    });

    return { issue, externalIssueId, title, tags, lastSeen };
  }

  private async upsertListedCustomPluginEvent(args: {
    source: ErrorSource;
    issue: ErrorIssue;
    eventRecord: ExternalPayloadRecord;
    externalIssueId: string;
    title: string;
    lastSeen: string;
    syncedEvents: number;
  }): Promise<boolean> {
    const eventLevel =
      readOptionalString(args.eventRecord.level) ?? args.issue.level;
    if (!shouldIngestByThreshold(eventLevel, args.source.logLevelThreshold)) {
      return false;
    }

    const externalEventId =
      readPluginExternalId(args.eventRecord) ??
      `${args.externalIssueId}:event:${String(args.syncedEvents + 1)}`;
    const parsedEventTags = parseIssueTags(args.eventRecord.tags);
    const exception = extractException(args.eventRecord);
    const breadcrumbs = extractBreadcrumbs(args.eventRecord);
    const contexts = readRecord(args.eventRecord.contexts);
    const trace = readRecord(contexts?.trace);
    const contextsWithBreadcrumbs = mergeContextsWithBreadcrumbs(
      contexts,
      breadcrumbs,
    );
    const eventTimestamp = readPluginEventTimestamp(
      args.eventRecord,
      args.lastSeen,
    );
    const message =
      readOptionalString(args.eventRecord.message) ??
      readOptionalString(args.eventRecord.title) ??
      readOptionalString(args.eventRecord.name) ??
      readOptionalString(args.eventRecord.culprit) ??
      args.title;
    const environment =
      readOptionalString(args.eventRecord.environment) ??
      extractTagValue(parsedEventTags, "environment") ??
      args.issue.environment;
    const release =
      readPluginRelease(args.eventRecord) ??
      extractTagValue(parsedEventTags, "release") ??
      args.issue.release;
    const serverName =
      readOptionalString(args.eventRecord.serverName) ??
      readOptionalString(readRecord(args.eventRecord.host)?.name) ??
      readOptionalString(args.eventRecord.hostname);
    const exceptionType =
      exception.exceptionType ?? readOptionalString(args.eventRecord.type);
    const exceptionValue =
      exception.exceptionValue ?? readOptionalString(args.eventRecord.value);

    await this.eventsRepository.upsert({
      sourceId: args.source.id,
      issueId: args.issue.id,
      externalEventId,
      timestamp: eventTimestamp,
      message,
      exceptionType,
      exceptionValue,
      exceptionMechanism:
        exception.mechanism ?? readRecord(args.eventRecord.mechanism),
      stacktrace:
        exception.stacktrace ?? readRecord(args.eventRecord.stacktrace),
      inAppFrames:
        exception.inAppFrames ?? readRecordArray(args.eventRecord.inAppFrames),
      tags: parsedEventTags,
      contexts: contextsWithBreadcrumbs,
      userContext: readRecord(args.eventRecord.user),
      requestContext: readRecord(args.eventRecord.request),
      environment,
      release,
      serverName,
      traceId:
        readOptionalString(trace?.trace_id ?? trace?.traceId) ??
        readOptionalString(args.eventRecord.traceId),
      requestId:
        readOptionalString(trace?.span_id ?? trace?.spanId) ??
        readOptionalString(args.eventRecord.requestId),
      transactionName:
        readOptionalString(args.eventRecord.transaction) ??
        readOptionalString(args.eventRecord.transactionName),
      additionalMetadata: args.eventRecord,
    });
    return true;
  }

  private async syncListedCustomPluginIssueEvents(args: {
    source: ErrorSource;
    pluginId: string;
    auth: JsonInputObject;
    issueContext: CustomPluginIssueContext;
    since: string | undefined;
    until: string;
    signal: AbortSignal | undefined;
  }): Promise<number> {
    let syncedEvents = 0;
    let eventCursor: string | undefined;
    let eventPageCount = 0;
    let eventsHasMore = true;

    while (
      eventsHasMore &&
      eventPageCount < MAX_GENERIC_PLUGIN_EVENT_PAGES_PER_ISSUE
    ) {
      eventPageCount += 1;
      const eventPage = await this.listCustomPluginIssueEventsPage(
        args,
        eventCursor,
        eventPageCount,
      );
      eventsHasMore = eventPage.hasMore && eventPage.events.length > 0;
      eventCursor = eventPage.nextCursor;
      syncedEvents = await this.syncCustomPluginEventPage(args, eventPage.events, syncedEvents);

      if (
        eventPage.nextCursor === undefined &&
        eventPage.events.length < MAX_GENERIC_PLUGIN_ISSUES_PER_PAGE
      ) {
        eventsHasMore = false;
      }
    }

    if (eventsHasMore) {
      throw new Error(
        `Plugin sync reached the ${String(MAX_GENERIC_PLUGIN_EVENT_PAGES_PER_ISSUE)} event page limit before all events were fetched.`,
      );
    }

    return syncedEvents;
  }

  private async listCustomPluginIssueEventsPage(
    args: {
      source: ErrorSource;
      pluginId: string;
      auth: JsonInputObject;
      issueContext: CustomPluginIssueContext;
      since: string | undefined;
      until: string;
      signal: AbortSignal | undefined;
    },
    cursor: string | undefined,
    pageCount: number,
  ) {
    args.signal?.throwIfAborted();
    const eventPageStartMs = Date.now();
    const eventResult = await this.pluginRuntime.executeAction({
        pluginId: args.pluginId,
        actionId: resolveErrorSourceProviderActionId({
          runtime: this.pluginRuntime,
          pluginId: args.pluginId,
          sourceType: args.source.sourceType,
          action: "listIssueEvents",
        }),
        auth: args.auth,
        input: {
          ...buildGenericPluginSyncInput({
            source: args.source,
            query: "*",
            limit: MAX_GENERIC_PLUGIN_ISSUES_PER_PAGE,
            since: args.since,
            until: args.until,
          }),
          issueId: args.issueContext.externalIssueId,
          cursor,
        },
    }, { signal: args.signal });
    if (!eventResult.ok) {
      throw new Error(
        `Plugin "${args.pluginId}" failed to list issue events for source sync: ${eventResult.summary}`,
      );
    }
    const eventPage = readPluginEventBatch(eventResult.data);
    if (eventPage === null) {
      throw new Error(`Plugin "${args.pluginId}" returned an invalid event batch for source sync`);
    }
    log.info("[sync] pluginListIssueEvents", {
      id: args.source.id,
      issue: args.issueContext.externalIssueId,
      page: pageCount,
      returned: eventPage.events.length,
      hasMore: eventPage.hasMore && eventPage.events.length > 0,
      elapsedMs: formatElapsedMs(eventPageStartMs),
    });
    return eventPage;
  }

  private async syncCustomPluginEventPage(
    args: { source: ErrorSource; issueContext: CustomPluginIssueContext },
    eventRecords: ExternalPayloadRecord[],
    syncedEvents: number,
  ): Promise<number> {
    let nextSyncedEvents = syncedEvents;
    for (const eventRecord of eventRecords) {
      const didSync = await this.upsertListedCustomPluginEvent({
        source: args.source,
        issue: args.issueContext.issue,
        eventRecord,
        externalIssueId: args.issueContext.externalIssueId,
        title: args.issueContext.title,
        lastSeen: args.issueContext.lastSeen,
        syncedEvents: nextSyncedEvents,
      });
      if (didSync) nextSyncedEvents += 1;
    }
    return nextSyncedEvents;
  }

  private async upsertSyntheticCustomPluginEvent(
    source: ErrorSource,
    issueContext: CustomPluginIssueContext,
    issueRecord: ExternalPayloadRecord,
  ): Promise<void> {
    const syntheticEventId =
      readOptionalString(issueRecord.latestEventId) ??
      readOptionalString(issueRecord.eventId) ??
      `${issueContext.externalIssueId}:latest`;
    const syntheticMessage =
      readOptionalString(issueRecord.message) ??
      readOptionalString(issueRecord.culprit) ??
      issueContext.title;
    const serverName =
      readOptionalString(issueRecord.serverName) ??
      readOptionalString(readRecord(issueRecord.host)?.name) ??
      readOptionalString(issueRecord.hostname);
    const environment =
      readOptionalString(issueRecord.environment) ??
      extractTagValue(issueContext.tags, "environment");

    await this.eventsRepository.upsert({
      sourceId: source.id,
      issueId: issueContext.issue.id,
      externalEventId: syntheticEventId,
      timestamp: issueContext.lastSeen,
      message: syntheticMessage,
      exceptionType: readOptionalString(issueRecord.type),
      exceptionValue: readOptionalString(issueRecord.value),
      exceptionMechanism: null,
      stacktrace: readRecord(issueRecord.stacktrace),
      inAppFrames: readRecordArray(issueRecord.inAppFrames),
      tags: issueContext.tags,
      contexts: readRecord(issueRecord.contexts),
      userContext: readRecord(issueRecord.user),
      requestContext: readRecord(issueRecord.request),
      environment,
      release: readPluginRelease(issueRecord),
      serverName,
      traceId: readOptionalString(issueRecord.traceId),
      requestId: readOptionalString(issueRecord.requestId),
      transactionName: readOptionalString(issueRecord.transactionName),
      additionalMetadata: issueRecord,
    });
  }

  private async syncCollectedIssueEvents(args: {
    source: ErrorSource;
    pluginId: string;
    auth: JsonInputObject;
    hasListIssueEvents: boolean;
    collectedIssues: {
      issueContext: CustomPluginIssueContext;
      issueRecord: ExternalPayloadRecord;
    }[];
    since: string | undefined;
    until: string;
    signal: AbortSignal | undefined;
  }): Promise<number> {
    if (!args.hasListIssueEvents) {
      for (const { issueContext, issueRecord } of args.collectedIssues) {
        await this.upsertSyntheticCustomPluginEvent(args.source, issueContext, issueRecord);
      }
      return args.collectedIssues.length;
    }

    const siblings = new AbortController();
    let issueSignal = siblings.signal;
    if (args.signal !== undefined) issueSignal = AbortSignal.any([args.signal, siblings.signal]);
    const counts = await mapWithConcurrency(
      args.collectedIssues,
      ISSUE_EVENT_SYNC_CONCURRENCY,
      ({ issueContext }) =>
        this.syncListedCustomPluginIssueEvents({
          source: args.source,
          pluginId: args.pluginId,
          auth: args.auth,
          issueContext,
          since: args.since,
          until: args.until,
          signal: issueSignal,
        }),
      () => {
        siblings.abort();
      },
    );
    return counts.reduce((total, count) => total + count, 0);
  }

  private async syncCustomPluginSource(
    source: ErrorSource,
    signal?: AbortSignal,
  ): Promise<{ sourceId: string; syncedIssues: number; syncedEvents: number }> {
    const pluginId = readSourcePluginId(source);
    const capabilities = this.readCustomPluginSyncCapabilities(
      source,
      pluginId,
    );
    const accessTokenRef = await refreshSourceAccessToken({
      source,
      sourcesRepository: this.sourcesRepository,
      pluginRuntime: this.pluginRuntime,
      credentialsStore: this.credentialsStore,
      signal,
    });
    const refreshedSource = { ...source, accessTokenRef };
    const auth = await buildPluginAuthFromSource(
      refreshedSource,
      this.pluginRuntime,
    );
    const syncStartedAt = new Date().toISOString();
    const since = readCustomPluginSyncSince(source);
    const until = syncStartedAt;
    let cursor: string | undefined;
    let pageCount = 0;
    let hasMore = true;
    const collectedIssues = new Map<
      string,
      { issueContext: CustomPluginIssueContext; issueRecord: ExternalPayloadRecord }
    >();

    while (hasMore && pageCount < MAX_GENERIC_PLUGIN_ISSUE_PAGES) {
      pageCount += 1;
      const page = await this.fetchCustomPluginIssuePage({
        source,
        pluginId,
        auth,
        issueAction: capabilities.issueAction,
        cursor,
        since,
        until,
        pageCount,
        signal,
      });
      hasMore = page.hasMore;
      cursor = page.nextCursor;

      for (const issueRecord of page.issues) {
        const issueContext = await this.upsertCustomPluginIssue(
          source,
          issueRecord,
          syncStartedAt,
        );
        if (issueContext === null) {
          continue;
        }
        collectedIssues.set(issueContext.externalIssueId, { issueContext, issueRecord });
      }

      if (
        page.nextCursor === undefined &&
        !page.hasMore &&
        page.issues.length < MAX_GENERIC_PLUGIN_ISSUES_PER_PAGE
      ) {
        hasMore = false;
      }
    }

    // Fail before fetching events if issue pagination hit its cap, so the
    // watermark never advances past unfetched issues. Events are fetched only
    // after every issue page has been collected.
    if (hasMore) {
      throw new Error(
        `Plugin sync reached the ${String(MAX_GENERIC_PLUGIN_ISSUE_PAGES)} page limit before all issues were fetched.`,
      );
    }

    const syncedEvents = await this.syncCollectedIssueEvents({
      source,
      pluginId,
      auth,
      hasListIssueEvents: capabilities.hasListIssueEvents,
      collectedIssues: [...collectedIssues.values()],
      since,
      until,
      signal,
    });

    await this.sourcesRepository.update({
      id: source.id,
      lastSyncAt: syncStartedAt,
      lastSyncStatus: "success",
      lastSyncError: null,
    });
    log.info("[sync] success", {
      id: source.id,
      type: source.sourceType,
      issues: collectedIssues.size,
      events: syncedEvents,
    });
    return {
      sourceId: source.id,
      syncedIssues: collectedIssues.size,
      syncedEvents,
    };
  }
}
