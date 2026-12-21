import type { JsonObject } from "../../shared/json";
import { randomUUID } from 'crypto'
import type { DbClient, DbRow } from '../desktop/desktop-database-client'
import type { ErrorIssue } from './desktop-error-sources.types'
import {
  nullableJsonRecordSchema,
  parseSqliteJson,
  sqliteIso,
  sqliteJsonText,
  sqliteNullableBoolean,
  sqliteNullableNumber,
  sqliteNullableText,
  sqliteNullableValue,
  sqliteNumber,
  sqliteText,
  type SqliteRow,
} from './desktop-sqlite-row'

export interface UpsertErrorIssueInput {
  sourceId: string
  externalIssueId: string
  externalShortId?: string | null
  title: string
  culprit?: string | null
  type?: string | null
  metadata?: JsonObject | null
  projectIdentifier?: string | null
  level: string
  status: string
  isUnhandled?: boolean | null
  firstSeen: string
  lastSeen: string
  eventCount: number
  userCount?: number | null
  tags?: JsonObject | null
  environment?: string | null
  release?: string | null
  platform?: string | null
  additionalMetadata?: JsonObject | null
}

export interface ErrorIssueDatabase {
  errorIssue: Pick<DbClient["errorIssue"], "upsert">;
  $batchSync?: DbClient["$batchSync"];
  $queryRaw?: DbClient["$queryRaw"];
}

const UPSERT_ERROR_ISSUE_SQL = `INSERT INTO "ErrorIssue" (
  "id", "sourceId", "externalIssueId", "externalShortId", "title", "culprit",
  "type", "metadata", "projectIdentifier", "level", "status", "isUnhandled",
  "firstSeen", "lastSeen", "eventCount", "userCount", "tags", "environment",
  "release", "platform", "additionalMetadata", "createdAt", "updatedAt"
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT("sourceId", "externalIssueId") DO UPDATE SET
  "externalShortId" = excluded."externalShortId",
  "title" = excluded."title",
  "culprit" = excluded."culprit",
  "type" = excluded."type",
  "metadata" = excluded."metadata",
  "projectIdentifier" = excluded."projectIdentifier",
  "level" = excluded."level",
  "status" = excluded."status",
  "isUnhandled" = excluded."isUnhandled",
  "firstSeen" = excluded."firstSeen",
  "lastSeen" = excluded."lastSeen",
  "eventCount" = excluded."eventCount",
  "userCount" = excluded."userCount",
  "tags" = excluded."tags",
  "environment" = excluded."environment",
  "release" = excluded."release",
  "platform" = excluded."platform",
  "additionalMetadata" = excluded."additionalMetadata",
  "updatedAt" = excluded."updatedAt"
RETURNING "id", "sourceId", "externalIssueId", "externalShortId", "title", "culprit",
  "type", "metadata", "projectIdentifier", "level", "status", "isUnhandled",
  "firstSeen", "lastSeen", "eventCount", "userCount", "tags", "environment",
  "release", "platform", "additionalMetadata", "diagnosisStatus",
  "diagnosisResult", "createdAt", "updatedAt"`

function toSqliteBooleanParam(value: boolean | null | undefined): number | null {
  if (value === null || value === undefined) return null
  return value ? 1 : 0
}

export class SqliteErrorIssuesRepositoryAdapter {
  constructor(private readonly db: ErrorIssueDatabase) {}

  async upsert(input: UpsertErrorIssueInput): Promise<ErrorIssue> {
    const issueData = this.toIssueData(input)
    const row = await this.db.errorIssue.upsert({
      where: { sourceId: input.sourceId, externalIssueId: input.externalIssueId },
      update: issueData,
      create: { id: randomUUID(), ...issueData },
    })
    return this.toDomain(row)
  }

  async upsertMany(inputs: readonly UpsertErrorIssueInput[]): Promise<ErrorIssue[]> {
    if (inputs.length === 0) return []
    const db = this.db
    if (db.$batchSync === undefined || db.$queryRaw === undefined) {
      const results: ErrorIssue[] = []
      for (const input of inputs) results.push(await this.upsert(input))
      return results
    }
    const queryRaw = db.$queryRaw.bind(db)
    const now = new Date().toISOString()
    const rowPromises = await db.$batchSync(() =>
      inputs.map((input) =>
        queryRaw<SqliteRow>(
          UPSERT_ERROR_ISSUE_SQL,
          randomUUID(),
          input.sourceId,
          input.externalIssueId,
          sqliteNullableValue(input.externalShortId),
          input.title,
          sqliteNullableValue(input.culprit),
          sqliteNullableValue(input.type),
          sqliteJsonText(input.metadata),
          sqliteNullableValue(input.projectIdentifier),
          input.level,
          input.status,
          toSqliteBooleanParam(input.isUnhandled),
          input.firstSeen,
          input.lastSeen,
          input.eventCount,
          sqliteNullableValue(input.userCount),
          sqliteJsonText(input.tags),
          sqliteNullableValue(input.environment),
          sqliteNullableValue(input.release),
          sqliteNullableValue(input.platform),
          sqliteJsonText(input.additionalMetadata),
          now,
          now,
        ),
      ),
    )
    const rowLists = await Promise.all(rowPromises)
    return rowLists.map((rows) => {
      const row = rows[0]
      if (row === undefined) throw new Error('errorIssue.upsertMany failed to return row')
      return this.toDomain(row)
    })
  }

  private toDomain(row: SqliteRow): ErrorIssue {
    return {
      id: sqliteText(row.id),
      sourceId: sqliteText(row.sourceId),
      externalIssueId: sqliteText(row.externalIssueId),
      externalShortId: sqliteNullableText(row.externalShortId),
      title: sqliteText(row.title),
      culprit: sqliteNullableText(row.culprit),
      type: sqliteNullableText(row.type),
      metadata: parseSqliteJson(row.metadata, nullableJsonRecordSchema, null),
      projectIdentifier: sqliteNullableText(row.projectIdentifier),
      level: sqliteText(row.level, 'error'),
      status: sqliteText(row.status, 'unresolved'),
      isUnhandled: sqliteNullableBoolean(row.isUnhandled),
      firstSeen: sqliteIso(row.firstSeen),
      lastSeen: sqliteIso(row.lastSeen),
      eventCount: sqliteNumber(row.eventCount),
      userCount: sqliteNullableNumber(row.userCount),
      tags: parseSqliteJson(row.tags, nullableJsonRecordSchema, null),
      environment: sqliteNullableText(row.environment),
      release: sqliteNullableText(row.release),
      platform: sqliteNullableText(row.platform),
      additionalMetadata: parseSqliteJson(
        row.additionalMetadata,
        nullableJsonRecordSchema,
        null,
      ),
      diagnosisStatus: sqliteNullableText(row.diagnosisStatus),
      diagnosisResult: parseSqliteJson(row.diagnosisResult, nullableJsonRecordSchema, null),
      createdAt: sqliteIso(row.createdAt),
      updatedAt: sqliteIso(row.updatedAt),
    }
  }

  private toIssueData(input: UpsertErrorIssueInput): DbRow {
    return {
      sourceId: input.sourceId,
      externalIssueId: input.externalIssueId,
      externalShortId: sqliteNullableValue(input.externalShortId),
      title: input.title,
      culprit: sqliteNullableValue(input.culprit),
      type: sqliteNullableValue(input.type),
      metadata: sqliteJsonText(input.metadata),
      projectIdentifier: sqliteNullableValue(input.projectIdentifier),
      level: input.level,
      status: input.status,
      isUnhandled: sqliteNullableValue(input.isUnhandled),
      firstSeen: input.firstSeen,
      lastSeen: input.lastSeen,
      eventCount: input.eventCount,
      userCount: sqliteNullableValue(input.userCount),
      tags: sqliteJsonText(input.tags),
      environment: sqliteNullableValue(input.environment),
      release: sqliteNullableValue(input.release),
      platform: sqliteNullableValue(input.platform),
      additionalMetadata: sqliteJsonText(input.additionalMetadata),
    }
  }
}
