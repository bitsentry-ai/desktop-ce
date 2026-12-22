import type { JsonObject } from "../../shared/json";
import { randomUUID } from 'crypto'
import type { DbClient, DbRow } from '../desktop/desktop-database-client'
import type { ErrorEvent } from './desktop-error-sources.types'
import {
  nullableJsonRecordArraySchema,
  nullableJsonRecordSchema,
  parseSqliteJson,
  sqliteIso,
  sqliteJsonArrayText,
  sqliteJsonText,
  sqliteNullableValue,
  sqliteNullableText,
  sqliteText,
  type SqliteRow,
} from './desktop-sqlite-row'

export interface UpsertErrorEventInput {
  sourceId: string
  issueId: string
  externalEventId: string
  timestamp: string
  message?: string | null
  exceptionType?: string | null
  exceptionValue?: string | null
  exceptionMechanism?: JsonObject | null
  stacktrace?: JsonObject | null
  inAppFrames?: Array<JsonObject> | null
  tags?: JsonObject | null
  contexts?: JsonObject | null
  userContext?: JsonObject | null
  requestContext?: JsonObject | null
  environment?: string | null
  release?: string | null
  serverName?: string | null
  traceId?: string | null
  requestId?: string | null
  transactionName?: string | null
  additionalMetadata?: JsonObject | null
}

export interface ErrorEventDatabase {
  errorEvent: Pick<DbClient["errorEvent"], "upsert">;
  $executeBatch?: DbClient["$executeBatch"];
}

const UPSERT_ERROR_EVENT_SQL = `INSERT INTO "ErrorEvent" (
  "id", "sourceId", "issueId", "externalEventId", "timestamp", "message",
  "exceptionType", "exceptionValue", "exceptionMechanism", "stacktrace",
  "inAppFrames", "tags", "contexts", "userContext", "requestContext",
  "environment", "release", "serverName", "traceId", "requestId",
  "transactionName", "additionalMetadata", "createdAt", "updatedAt"
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT("sourceId", "externalEventId") DO UPDATE SET
  "issueId" = excluded."issueId",
  "timestamp" = excluded."timestamp",
  "message" = excluded."message",
  "exceptionType" = excluded."exceptionType",
  "exceptionValue" = excluded."exceptionValue",
  "exceptionMechanism" = excluded."exceptionMechanism",
  "stacktrace" = excluded."stacktrace",
  "inAppFrames" = excluded."inAppFrames",
  "tags" = excluded."tags",
  "contexts" = excluded."contexts",
  "userContext" = excluded."userContext",
  "requestContext" = excluded."requestContext",
  "environment" = excluded."environment",
  "release" = excluded."release",
  "serverName" = excluded."serverName",
  "traceId" = excluded."traceId",
  "requestId" = excluded."requestId",
  "transactionName" = excluded."transactionName",
  "additionalMetadata" = excluded."additionalMetadata",
  "updatedAt" = excluded."updatedAt"`

export class SqliteErrorEventsRepositoryAdapter {
  constructor(private readonly db: ErrorEventDatabase) {}

  async upsert(input: UpsertErrorEventInput): Promise<ErrorEvent> {
    const eventData = this.toEventData(input)
    const row = await this.db.errorEvent.upsert({
      where: { sourceId: input.sourceId, externalEventId: input.externalEventId },
      update: eventData,
      create: { id: randomUUID(), ...eventData },
    })
    return this.toDomain(row)
  }

  async upsertMany(inputs: readonly UpsertErrorEventInput[]): Promise<void> {
    if (inputs.length === 0) return
    if (this.db.$executeBatch === undefined) {
      for (const input of inputs) await this.upsert(input)
      return
    }
    const now = new Date().toISOString()
    const statements = inputs.map((input) => ({
      sql: UPSERT_ERROR_EVENT_SQL,
      parameters: [
        randomUUID(),
        input.sourceId,
        input.issueId,
        input.externalEventId,
        input.timestamp,
        sqliteNullableValue(input.message),
        sqliteNullableValue(input.exceptionType),
        sqliteNullableValue(input.exceptionValue),
        sqliteJsonText(input.exceptionMechanism),
        sqliteJsonText(input.stacktrace),
        sqliteJsonArrayText(input.inAppFrames),
        sqliteJsonText(input.tags),
        sqliteJsonText(input.contexts),
        sqliteJsonText(input.userContext),
        sqliteJsonText(input.requestContext),
        sqliteNullableValue(input.environment),
        sqliteNullableValue(input.release),
        sqliteNullableValue(input.serverName),
        sqliteNullableValue(input.traceId),
        sqliteNullableValue(input.requestId),
        sqliteNullableValue(input.transactionName),
        sqliteJsonText(input.additionalMetadata),
        now,
        now,
      ],
    }))
    await this.db.$executeBatch(statements)
  }

  private toDomain(row: SqliteRow): ErrorEvent {
    return {
      id: sqliteText(row.id),
      sourceId: sqliteText(row.sourceId),
      issueId: sqliteText(row.issueId),
      externalEventId: sqliteText(row.externalEventId),
      timestamp: sqliteIso(row.timestamp),
      message: sqliteNullableText(row.message),
      exceptionType: sqliteNullableText(row.exceptionType),
      exceptionValue: sqliteNullableText(row.exceptionValue),
      exceptionMechanism: parseSqliteJson(row.exceptionMechanism, nullableJsonRecordSchema, null),
      stacktrace: parseSqliteJson(row.stacktrace, nullableJsonRecordSchema, null),
      inAppFrames: parseSqliteJson(row.inAppFrames, nullableJsonRecordArraySchema, null),
      tags: parseSqliteJson(row.tags, nullableJsonRecordSchema, null),
      contexts: parseSqliteJson(row.contexts, nullableJsonRecordSchema, null),
      userContext: parseSqliteJson(row.userContext, nullableJsonRecordSchema, null),
      requestContext: parseSqliteJson(row.requestContext, nullableJsonRecordSchema, null),
      environment: sqliteNullableText(row.environment),
      release: sqliteNullableText(row.release),
      serverName: sqliteNullableText(row.serverName),
      traceId: sqliteNullableText(row.traceId),
      requestId: sqliteNullableText(row.requestId),
      transactionName: sqliteNullableText(row.transactionName),
      additionalMetadata: parseSqliteJson(
        row.additionalMetadata,
        nullableJsonRecordSchema,
        null,
      ),
      createdAt: sqliteIso(row.createdAt),
      updatedAt: sqliteIso(row.updatedAt),
    }
  }

  private toEventData(input: UpsertErrorEventInput): DbRow {
    return {
      sourceId: input.sourceId,
      issueId: input.issueId,
      externalEventId: input.externalEventId,
      timestamp: input.timestamp,
      message: sqliteNullableValue(input.message),
      exceptionType: sqliteNullableValue(input.exceptionType),
      exceptionValue: sqliteNullableValue(input.exceptionValue),
      exceptionMechanism: sqliteJsonText(input.exceptionMechanism),
      stacktrace: sqliteJsonText(input.stacktrace),
      inAppFrames: sqliteJsonArrayText(input.inAppFrames),
      tags: sqliteJsonText(input.tags),
      contexts: sqliteJsonText(input.contexts),
      userContext: sqliteJsonText(input.userContext),
      requestContext: sqliteJsonText(input.requestContext),
      environment: sqliteNullableValue(input.environment),
      release: sqliteNullableValue(input.release),
      serverName: sqliteNullableValue(input.serverName),
      traceId: sqliteNullableValue(input.traceId),
      requestId: sqliteNullableValue(input.requestId),
      transactionName: sqliteNullableValue(input.transactionName),
      additionalMetadata: sqliteJsonText(input.additionalMetadata),
    }
  }
}
