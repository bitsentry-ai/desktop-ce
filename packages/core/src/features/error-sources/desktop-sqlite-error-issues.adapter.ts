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
