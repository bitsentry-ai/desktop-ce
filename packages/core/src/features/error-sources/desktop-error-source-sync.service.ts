import type { JsonInputObject, JsonObject, JsonValue } from "../../shared/json";
import { getErrorMessage } from "../../shared/errors";
import log from "electron-log";
import {
  SqliteErrorEventsRepositoryAdapter,
  type UpsertErrorEventInput,
} from "./desktop-sqlite-error-events.adapter";
import {
  SqliteErrorIssuesRepositoryAdapter,
  type UpsertErrorIssueInput,
} from "./desktop-sqlite-error-issues.adapter";
import { SqliteErrorSourcesRepositoryAdapter } from "./desktop-sqlite-error-sources.adapter";
import type {
  ErrorIssue,
  ErrorSource,
  LogLevelThreshold,
} from "./desktop-error-sources.types";
import { createDesktopNodeConnectorRuntimeService } from "../connectors/node";
import type { DesktopConnectorRuntimeService } from "../connectors";
import {
  hasErrorSourceProviderAction,
  resolveErrorSourceProviderActionId,
} from "./desktop-connector-error-source-actions";
import { refreshSourceAccessToken } from "./refresh-source-access-token";
import {
  resolveErrorSourceCredentials,
  type ErrorSourceCredentialsStore,
} from "./resolve-error-source-credentials";
import {
  buildGenericConnectorQueryInput,
  buildConnectorAuthFromSource,
  readOptionalString,
  readConnectorEventBatch,
  readValidatedConnectorIssueBatch as readConnectorIssueBatch,
  readSourceConnectorId,
} from "./desktop-error-source-connector-helpers";

type ExternalPayloadRecord = JsonObject;

type ErrorSourcesRepository = Pick<
  SqliteErrorSourcesRepositoryAdapter,
  "findById" | "findSyncEnabled" | "update" | "updateSyncStatus"
>;
type ErrorIssuesRepository = Pick<SqliteErrorIssuesRepositoryAdapter, "upsertMany">;
type ErrorEventsRepository = Pick<SqliteErrorEventsRepositoryAdapter, "upsertMany">;

interface CustomConnectorSyncCapabilities {
  issueAction: "listIssues" | "queryIssues";
  hasListIssueEvents: boolean;
}

interface CustomConnectorIssueContext {
  issue: ErrorIssue;
  externalIssueId: string;
  title: string;
  tags: JsonObject;
  lastSeen: string;
}

const MAX_GENERIC_CONNECTOR_ISSUE_PAGES = 10;
const MAX_GENERIC_CONNECTOR_ISSUES_PER_PAGE = 100;
const MAX_GENERIC_CONNECTOR_EVENT_PAGES_PER_ISSUE = 10;
const ISSUE_EVENT_SYNC_CONCURRENCY = 6;
const POSTHOG_SYNC_LOOKBACK_MS = 60 * 60 * 1000;
const SENTRY_INITIAL_SYNC_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const GENERIC_CONNECTOR_INITIAL_SYNC_LOOKBACK_MS = 24 * 60 * 60 * 1000;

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

function readRecord(value: JsonValue | undefined): ExternalPayloadRecord | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value;
  }
  return null;
}

function readRecordArray(value: JsonValue | undefined): ExternalPayloadRecord[] {
  if (!Array.isArray(value)) return [];
  const records: ExternalPayloadRecord[] = [];
  for (const item of value) {
    const record = readRecord(item);
    if (record !== null) records.push(record);
  }
  return records;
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

function addIssueTag(output: JsonObject, tag: JsonValue | undefined): void {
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

function addIssueTagRecord(output: JsonObject, tags: JsonValue | undefined): void {
  const tagsRecord = readRecord(tags);
  if (tagsRecord === null) return;
  for (const [key, value] of Object.entries(tagsRecord)) {
    const normalizedKey = key.trim();
    if (normalizedKey.length > 0) output[normalizedKey] = value;
  }
}

function parseIssueTags(tags: JsonValue | undefined) {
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
  const exceptionData = readRecord(exceptionEntry?.data);
  const first = readRecordArray(exceptionData?.values)[0];
  const stacktrace = readRecord(first?.stacktrace);
  const frames = readRecordArray(stacktrace?.frames);

  return {
    exceptionType: readOptionalString(first?.type),
    exceptionValue: readOptionalString(first?.value),
    stacktrace,
    inAppFrames: frames.filter(
      (frame) => frame.inApp === true || frame.in_app === true,
    ),
    mechanism: readRecord(first?.mechanism),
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

function readConnectorExternalId(record: ExternalPayloadRecord): string | null {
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

function readCustomConnectorSyncSince(source: ErrorSource): string | undefined {
  if (source.lastSyncAt === null) {
    if (source.sourceType === "sentry") {
      return new Date(Date.now() - SENTRY_INITIAL_SYNC_LOOKBACK_MS).toISOString();
    }

    return new Date(Date.now() - GENERIC_CONNECTOR_INITIAL_SYNC_LOOKBACK_MS).toISOString();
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

function readConnectorProjectIdentifier(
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

function readConnectorRelease(record: ExternalPayloadRecord): string | null {
  const direct = readOptionalString(record.release);
  if (direct !== null) {
    return direct;
  }

  return readRecordString(readRecord(record.release), "version");
}

function readConnectorNumericCount(value: unknown): number | null {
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

function readConnectorBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") {
    return value;
  }

  return null;
}

function readConnectorIssueTimestamp(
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

function readConnectorEventTimestamp(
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
    private readonly connectorRuntime: DesktopConnectorRuntimeService = createDesktopNodeConnectorRuntimeService(),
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
        results.push({
          sourceId: source.id,
          syncedIssues: 0,
          syncedEvents: 0,
          error: getErrorMessage(error),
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
      return await this.syncCustomConnectorSource(source, signal);
    } catch (error) {
      const message = getErrorMessage(error);
      log.error("[sync] failed", {
        id: source.id,
        elapsedMs: formatElapsedMs(syncStartMs),
        message,
      });
      await this.sourcesRepository.update({
        id: source.id,
        lastSyncStatus: "failed",
        lastSyncError: message,
      }).catch((updateError: unknown) => {
        log.error("[sync] could not save the failed status", { id: source.id }, updateError);
      });
      throw error;
    }
  }

  private readCustomConnectorSyncCapabilities(
    source: ErrorSource,
    connectorId: string,
  ): CustomConnectorSyncCapabilities {
    const connector = this.connectorRuntime.getConnector(connectorId);
    if (connector?.metadata?.dataSource?.sourceType !== source.sourceType) {
      throw new Error(
        `Error source connector "${connectorId}" does not match source type ${source.sourceType}`,
      );
    }

    const hasListIssues = hasErrorSourceProviderAction(connector, "listIssues");
    const hasQueryIssues = hasErrorSourceProviderAction(connector, "queryIssues");
    if (!hasListIssues && !hasQueryIssues) {
      throw new Error(
        `Error source connector "${connectorId}" does not declare listIssues or queryIssues`,
      );
    }

    let issueAction: "listIssues" | "queryIssues" = "queryIssues";
    if (hasListIssues) {
      issueAction = "listIssues";
    }

    return {
      issueAction,
      hasListIssueEvents: hasErrorSourceProviderAction(
        connector,
        "listIssueEvents",
      ),
    };
  }

  private async fetchCustomConnectorIssuePage(args: {
    source: ErrorSource;
    connectorId: string;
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
    const result = await this.connectorRuntime.executeAction({
      connectorId: args.connectorId,
      actionId: resolveErrorSourceProviderActionId({
        runtime: this.connectorRuntime,
        connectorId: args.connectorId,
        sourceType: args.source.sourceType,
        action: args.issueAction,
      }),
      auth: args.auth,
      input: buildGenericConnectorQueryInput({
        source: args.source,
        query: "*",
        limit: MAX_GENERIC_CONNECTOR_ISSUES_PER_PAGE,
        cursor: args.cursor,
        since: args.since,
        until: args.until,
      }),
    }, { signal: args.signal });

    if (!result.ok) {
      throw new Error(
        `Connector "${args.connectorId}" failed to list issues for source sync: ${result.summary}`,
      );
    }

    const page = readConnectorIssueBatch(result.data);
    if (page === null) {
      throw new Error(
        `Connector "${args.connectorId}" returned an invalid issue batch for source sync`,
      );
    }

    log.info("[sync] connectorListIssues", {
      id: args.source.id,
      page: args.pageCount,
      returned: page.issues.length,
      hasMore: page.hasMore && page.issues.length > 0,
      elapsedMs: formatElapsedMs(pageStartMs),
    });
    return page;
  }

  private prepareCustomConnectorIssue(
    source: ErrorSource,
    issueRecord: ExternalPayloadRecord,
    syncStartedAt: string,
  ): {
    input: UpsertErrorIssueInput;
    externalIssueId: string;
    title: string;
    tags: JsonObject;
    lastSeen: string;
    issueRecord: ExternalPayloadRecord;
  } | null {
    const externalIssueId = readConnectorExternalId(issueRecord);
    if (externalIssueId === null) return null;

    const title =
      readOptionalString(issueRecord.title) ??
      readOptionalString(issueRecord.message) ??
      readOptionalString(issueRecord.name) ??
      "Untitled issue";
    const level = readOptionalString(issueRecord.level) ?? "error";
    if (!shouldIngestByThreshold(level, source.logLevelThreshold)) return null;

    const firstSeen = readConnectorIssueTimestamp(issueRecord, syncStartedAt);
    const lastSeen = toIsoOrNow(
      issueRecord.lastSeen ??
        issueRecord.last_seen ??
        issueRecord.timestamp ??
        issueRecord.updatedAt ??
        firstSeen,
    );
    const tags = parseIssueTags(issueRecord.tags);
    const input: UpsertErrorIssueInput = {
      sourceId: source.id,
      externalIssueId,
      externalShortId:
        readOptionalString(issueRecord.shortId) ??
        readOptionalString(issueRecord.externalShortId),
      title,
      culprit: readOptionalString(issueRecord.culprit),
      type: readOptionalString(issueRecord.type),
      metadata: readRecord(issueRecord.metadata),
      projectIdentifier: readConnectorProjectIdentifier(issueRecord),
      level,
      status:
        readOptionalString(issueRecord.status) ??
        readOptionalString(issueRecord.state) ??
        "unresolved",
      isUnhandled: readConnectorBoolean(issueRecord.isUnhandled),
      firstSeen,
      lastSeen,
      eventCount:
        readConnectorNumericCount(issueRecord.eventCount ?? issueRecord.count) ??
        1,
      userCount: readConnectorNumericCount(issueRecord.userCount),
      tags,
      environment:
        readOptionalString(issueRecord.environment) ??
        extractTagValue(tags, "environment"),
      release:
        readConnectorRelease(issueRecord) ?? extractTagValue(tags, "release"),
      platform: readOptionalString(issueRecord.platform) ?? source.sourceType,
      additionalMetadata: issueRecord,
    };
    return { input, externalIssueId, title, tags, lastSeen, issueRecord };
  }

  private async upsertCustomConnectorIssuePage(
    source: ErrorSource,
    issueRecords: readonly ExternalPayloadRecord[],
    syncStartedAt: string,
  ): Promise<Array<{ issueContext: CustomConnectorIssueContext; issueRecord: ExternalPayloadRecord }>> {
    const prepared = issueRecords
      .map((issueRecord) => this.prepareCustomConnectorIssue(source, issueRecord, syncStartedAt))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    if (prepared.length === 0) return [];

    const issues = await this.issuesRepository.upsertMany(prepared.map((item) => item.input));

    return prepared.map((item, index) => ({
      issueContext: {
        issue: issues[index],
        externalIssueId: item.externalIssueId,
        title: item.title,
        tags: item.tags,
        lastSeen: item.lastSeen,
      },
      issueRecord: item.issueRecord,
    }));
  }

  private prepareListedCustomConnectorEvent(args: {
    source: ErrorSource;
    issue: ErrorIssue;
    eventRecord: ExternalPayloadRecord;
    externalIssueId: string;
    title: string;
    lastSeen: string;
    syncedEvents: number;
  }): UpsertErrorEventInput | null {
    const eventLevel =
      readOptionalString(args.eventRecord.level) ?? args.issue.level;
    if (!shouldIngestByThreshold(eventLevel, args.source.logLevelThreshold)) {
      return null;
    }

    const externalEventId =
      readConnectorExternalId(args.eventRecord) ??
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
    const eventTimestamp = readConnectorEventTimestamp(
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
      readConnectorRelease(args.eventRecord) ??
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

    return {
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
    };
  }

  private async syncListedCustomConnectorIssueEvents(args: {
    source: ErrorSource;
    connectorId: string;
    auth: JsonInputObject;
    issueContext: CustomConnectorIssueContext;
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
      eventPageCount < MAX_GENERIC_CONNECTOR_EVENT_PAGES_PER_ISSUE
    ) {
      eventPageCount += 1;
      const eventPage = await this.listCustomConnectorIssueEventsPage(
        args,
        eventCursor,
        eventPageCount,
      );
      eventsHasMore = eventPage.hasMore && eventPage.events.length > 0;
      eventCursor = eventPage.nextCursor;
      syncedEvents = await this.syncCustomConnectorEventPage(args, eventPage.events, syncedEvents);

      if (
        eventPage.nextCursor === undefined &&
        eventPage.events.length < MAX_GENERIC_CONNECTOR_ISSUES_PER_PAGE
      ) {
        eventsHasMore = false;
      }
    }

    if (eventsHasMore) {
      throw new Error(
        `Connector sync reached the ${String(MAX_GENERIC_CONNECTOR_EVENT_PAGES_PER_ISSUE)} event page limit before all events were fetched.`,
      );
    }

    return syncedEvents;
  }

  private async listCustomConnectorIssueEventsPage(
    args: {
      source: ErrorSource;
      connectorId: string;
      auth: JsonInputObject;
      issueContext: CustomConnectorIssueContext;
      since: string | undefined;
      until: string;
      signal: AbortSignal | undefined;
    },
    cursor: string | undefined,
    pageCount: number,
  ) {
    args.signal?.throwIfAborted();
    const eventPageStartMs = Date.now();
    const eventResult = await this.connectorRuntime.executeAction({
        connectorId: args.connectorId,
        actionId: resolveErrorSourceProviderActionId({
          runtime: this.connectorRuntime,
          connectorId: args.connectorId,
          sourceType: args.source.sourceType,
          action: "listIssueEvents",
        }),
        auth: args.auth,
        input: {
          ...buildGenericConnectorQueryInput({
            source: args.source,
            query: "*",
            limit: MAX_GENERIC_CONNECTOR_ISSUES_PER_PAGE,
            since: args.since,
            until: args.until,
          }),
          issueId: args.issueContext.externalIssueId,
          cursor,
        },
    }, { signal: args.signal });
    if (!eventResult.ok) {
      throw new Error(
        `Connector "${args.connectorId}" failed to list issue events for source sync: ${eventResult.summary}`,
      );
    }
    const eventPage = readConnectorEventBatch(eventResult.data);
    if (eventPage === null) {
      throw new Error(`Connector "${args.connectorId}" returned an invalid event batch for source sync`);
    }
    log.info("[sync] connectorListIssueEvents", {
      id: args.source.id,
      issue: args.issueContext.externalIssueId,
      page: pageCount,
      returned: eventPage.events.length,
      hasMore: eventPage.hasMore && eventPage.events.length > 0,
      elapsedMs: formatElapsedMs(eventPageStartMs),
    });
    return eventPage;
  }

  private async persistEventsBatch(inputs: readonly UpsertErrorEventInput[]): Promise<void> {
    if (inputs.length > 0) await this.eventsRepository.upsertMany(inputs);
  }

  private async syncCustomConnectorEventPage(
    args: { source: ErrorSource; issueContext: CustomConnectorIssueContext },
    eventRecords: ExternalPayloadRecord[],
    syncedEvents: number,
  ): Promise<number> {
    let nextSyncedEvents = syncedEvents;
    const batch: UpsertErrorEventInput[] = [];
    for (const eventRecord of eventRecords) {
      const prepared = this.prepareListedCustomConnectorEvent({
        source: args.source,
        issue: args.issueContext.issue,
        eventRecord,
        externalIssueId: args.issueContext.externalIssueId,
        title: args.issueContext.title,
        lastSeen: args.issueContext.lastSeen,
        syncedEvents: nextSyncedEvents,
      });
      if (prepared !== null) {
        batch.push(prepared);
        nextSyncedEvents += 1;
      }
    }
    await this.persistEventsBatch(batch);
    return nextSyncedEvents;
  }

  private buildSyntheticCustomConnectorEvent(
    source: ErrorSource,
    issueContext: CustomConnectorIssueContext,
    issueRecord: ExternalPayloadRecord,
  ): UpsertErrorEventInput {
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

    return {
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
      release: readConnectorRelease(issueRecord),
      serverName,
      traceId: readOptionalString(issueRecord.traceId),
      requestId: readOptionalString(issueRecord.requestId),
      transactionName: readOptionalString(issueRecord.transactionName),
      additionalMetadata: issueRecord,
    };
  }

  private async syncCollectedIssueEvents(args: {
    source: ErrorSource;
    connectorId: string;
    auth: JsonInputObject;
    hasListIssueEvents: boolean;
    collectedIssues: {
      issueContext: CustomConnectorIssueContext;
      issueRecord: ExternalPayloadRecord;
    }[];
    since: string | undefined;
    until: string;
    signal: AbortSignal | undefined;
  }): Promise<number> {
    if (!args.hasListIssueEvents) {
      const syntheticEvents = args.collectedIssues.map(({ issueContext, issueRecord }) =>
        this.buildSyntheticCustomConnectorEvent(args.source, issueContext, issueRecord),
      );
      await this.persistEventsBatch(syntheticEvents);
      return syntheticEvents.length;
    }

    const siblings = new AbortController();
    let issueSignal = siblings.signal;
    if (args.signal !== undefined) issueSignal = AbortSignal.any([args.signal, siblings.signal]);
    const counts = await mapWithConcurrency(
      args.collectedIssues,
      ISSUE_EVENT_SYNC_CONCURRENCY,
      ({ issueContext }) =>
        this.syncListedCustomConnectorIssueEvents({
          source: args.source,
          connectorId: args.connectorId,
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

  private async syncCustomConnectorSource(
    source: ErrorSource,
    signal?: AbortSignal,
  ): Promise<{ sourceId: string; syncedIssues: number; syncedEvents: number }> {
    const connectorId = readSourceConnectorId(source);
    const capabilities = this.readCustomConnectorSyncCapabilities(
      source,
      connectorId,
    );
    const accessTokenRef = await refreshSourceAccessToken({
      source,
      sourcesRepository: this.sourcesRepository,
      connectorRuntime: this.connectorRuntime,
      credentialsStore: this.credentialsStore,
      signal,
    });
    const refreshedSource = { ...source, accessTokenRef };
    const auth = await buildConnectorAuthFromSource(
      refreshedSource,
      this.connectorRuntime,
    );
    const syncStartedAt = new Date().toISOString();
    const since = readCustomConnectorSyncSince(source);
    const until = syncStartedAt;
    let cursor: string | undefined;
    let pageCount = 0;
    let hasMore = true;
    const collectedIssues = new Map<
      string,
      { issueContext: CustomConnectorIssueContext; issueRecord: ExternalPayloadRecord }
    >();

    while (hasMore && pageCount < MAX_GENERIC_CONNECTOR_ISSUE_PAGES) {
      pageCount += 1;
      const page = await this.fetchCustomConnectorIssuePage({
        source,
        connectorId,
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

      const syncedPageIssues = await this.upsertCustomConnectorIssuePage(
        source,
        page.issues,
        syncStartedAt,
      );
      for (const entry of syncedPageIssues) {
        collectedIssues.set(entry.issueContext.externalIssueId, entry);
      }
    }

    // Fail before fetching events if issue pagination hit its cap, so the
    // watermark never advances past unfetched issues. Events are fetched only
    // after every issue page has been collected.
    if (hasMore) {
      throw new Error(
        `Connector sync reached the ${String(MAX_GENERIC_CONNECTOR_ISSUE_PAGES)} page limit before all issues were fetched.`,
      );
    }

    const syncedEvents = await this.syncCollectedIssueEvents({
      source,
      connectorId,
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
