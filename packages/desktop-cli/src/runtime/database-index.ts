import { archiveRetiredDesktopData } from './archiveRetiredDesktopData.js'
import log from 'electron-log'
import { ensureConnectorStorageSchema } from './ensureConnectorStorageSchema.js'
import { existsSync, statSync } from 'node:fs'
import { mkdir, unlink } from 'fs/promises'
import path from 'path'
import { DatabaseUnavailableError, DbClient } from '@bitsentry-ce/core/features/desktop/desktop-database-client'
import type { RunbookSecretVault } from '@bitsentry-ce/core/features/runbooks'
import {
  createDatabaseSnapshot,
  isDatabaseBackupEnabled,
  listDatabaseCopies,
  restoreDatabaseSnapshot,
} from './database-backups.js'
import { clearStoredSourceSecrets } from './clearStoredSourceSecrets.js'
import { getDatabasePath, getDatabaseUrl } from './database-paths.js'
import { clearWindowStorage } from './electron-app.js'
import { LocalConnectorCredentialsStore } from './connector-credentials-store.js'
import { getRuntimeUserDataPath } from './runtime-paths.js'
import { renamePluginData } from './renamePluginData.js'
import { eraseFreePages, sealStoredRunbookSecrets } from './sealStoredRunbookSecrets.js'

let db: DbClient | null = null
// A database at this version skips runMigrations entirely, so every schema change must bump it.
const DATABASE_SCHEMA_VERSION = 26
const SOURCE_SECRETS_ERASED_KEY = 'error-source-secrets-erased'
const DATABASE_LOCK_WAIT_MS = 30_000
const DATABASE_LOCK_RETRY_DELAY_MS = 100

export type DesktopDatabaseRuntimeSeeders = {
  seedDefaults(client: DbClient): Promise<void>
}

let configuredSeeders: DesktopDatabaseRuntimeSeeders | null = null

export function configureDesktopDatabaseRuntime(seeders: DesktopDatabaseRuntimeSeeders): void {
  configuredSeeders = seeders
}

function getConfiguredSeeders(): DesktopDatabaseRuntimeSeeders {
  if (configuredSeeders === null) {
    throw new Error('Desktop database runtime has not been configured')
  }

  return configuredSeeders
}

function getDb(): DbClient {
  if (db === null) {
    throw new Error('Database has not been initialized')
  }

  return db
}

/**
 * Earlier authoring approvals soft-deleted a shell after persistence failed,
 * leaving matching deletedAt and updatedAt timestamps. Run this cleanup once
 * during the v21 migration instead of on every startup; later user deletes
 * stay tombstoned even when deletedAt and updatedAt land in the same millisecond.
 */
async function purgeFailedRunbookAuthoringAttempts(): Promise<void> {
  await getDb().$executeRawUnsafe(`
    DELETE FROM "RunbookAction"
    WHERE "runbookId" IN (
      SELECT "id" FROM "Runbook"
      WHERE "deletedAt" IS NOT NULL AND "deletedAt" = "updatedAt"
    )
  `)
  await getDb().$executeRawUnsafe(`
    DELETE FROM "Runbook"
    WHERE "deletedAt" IS NOT NULL AND "deletedAt" = "updatedAt"
  `)
}

/**
 * The last process to close the database locks everyone else out until its
 * checkpoint is on disk. On a slow disk that outlasts SQLite's own 5 second
 * wait, so keep trying. Nothing has been read or written yet, so it is safe.
 */
async function openDatabase(databasePath: string): Promise<DbClient> {
  const deadline = Date.now() + DATABASE_LOCK_WAIT_MS
  for (;;) {
    const file = statSync(databasePath, { throwIfNoEntry: false })
    const client = new DbClient({ datasources: { db: { url: getDatabaseUrl() } } })
    let failure: unknown
    try {
      // The short wait keeps the window responsive: SQLite blocks this thread while it waits.
      await client.$executeRawUnsafe('PRAGMA busy_timeout = 100; PRAGMA journal_mode = WAL')
    } catch (error) {
      failure = error
    }
    // A restore in another process puts a new file in place. This client then still has the old one.
    const replaced = file !== undefined && file.ino !== statSync(databasePath).ino
    if (failure === undefined && !replaced) return client
    await client.$disconnect()
    const busy = failure instanceof DatabaseUnavailableError && failure.code === 'database_busy'
    if (!replaced && (!busy || Date.now() >= deadline)) throw failure
    await new Promise((resolve) => setTimeout(resolve, DATABASE_LOCK_RETRY_DELAY_MS))
  }
}

export async function initializeDatabase(): Promise<DbClient> {
  if (db !== null) return db

  const seeders = getConfiguredSeeders()
  const databasePath = getDatabasePath()
  await mkdir(path.dirname(databasePath), { recursive: true })
  const backupWanted = isDatabaseBackupEnabled() && existsSync(databasePath)
  log.info('[database] Initializing SQLite', { databasePath })

  try {
    db = await openDatabase(databasePath)
    db.secretVault = new LocalConnectorCredentialsStore(getRuntimeUserDataPath())
    log.info('[database] Connected to SQLite')

    // FULL fsyncs the WAL on every commit, on the main thread. In WAL mode NORMAL only
    // syncs at checkpoints; it cannot corrupt the database and an app crash loses nothing.
    // Checkpoints are now the only sync; F_FULLFSYNC makes them reach disk on macOS.
    // PASSIVE checkpoints never shrink the -wal file; cap it at 32 MiB.
    await db.$executeRawUnsafe(`
      PRAGMA synchronous = NORMAL;
      PRAGMA checkpoint_fullfsync = ON;
      PRAGMA journal_size_limit = 33554432;
      PRAGMA busy_timeout = 5000;
    `)

    const backupPath = backupWanted ? await createDatabaseSnapshot(db) : null
    try {
      await runMigrations(db, db.secretVault)
    } catch (error) {
      if (backupPath === null || !isMigrationFailure(error)) throw error
      throw await restoreAfterFailedMigration(db, error, backupPath, databasePath)
    }
    if ((await getAppliedMigrationVersions()).has(22)) db.clearWindowStorage = clearWindowStorage
    const client = db
    client.eraseMovedSourceSecrets = () => eraseMovedSourceSecrets(client)

    await seeders.seedDefaults(db)
    await startDatabaseWorker(db)
  } catch (error) {
    log.error('[database] Initialization failed:', error)
    try {
      await db?.$disconnect()
    } catch (disconnectError) {
      log.warn('[database] Failed to close SQLite after initialization failure:', disconnectError)
    } finally {
      db = null
    }
    throw error
  }

  return db
}

/**
 * Only a migration whose own SQL went wrong. An older copy does not help against
 * a lock, a full or broken disk, a missing permission or a locked keychain.
 */
function isMigrationFailure(error: unknown): error is Error {
  return error instanceof Error && 'code' in error && /^SQLITE_(ERROR|CONSTRAINT|MISMATCH)/.test(String(error.code))
}

async function restoreAfterFailedMigration(
  client: DbClient,
  cause: Error,
  backupPath: string,
  databasePath: string,
): Promise<Error> {
  const failed = 'The local database could not be updated for this version.'
  try {
    const keptPath = await restoreDatabaseSnapshot(client, backupPath, databasePath)
    return new Error(`${failed} The copy from before this start was put back. The database it replaced is kept at ${keptPath}. Go back to the BitSentry version you used before.`, { cause })
  } catch (restoreError) {
    log.error('[database] Failed to restore snapshot:', restoreError)
    return new Error(`${failed} It was left as it is. A copy from before this start is at ${backupPath}. Go back to the BitSentry version you used before.`, { cause })
  }
}

async function startDatabaseWorker(client: DbClient): Promise<void> {
  try {
    await client.$startWorker()
  } catch (error) {
    // Checkpoints and thread reads then stay on the main connection.
    log.warn('[database] SQLite worker unavailable:', error)
  }
}

async function ensureMigrationLedger(): Promise<void> {
  await getDb().$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "_MigrationLedger" (
      "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
      "version" INTEGER NOT NULL,
      "name" TEXT NOT NULL,
      "appliedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `)
  await getDb().$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "_MigrationLedger_version_key" ON "_MigrationLedger"("version")
  `)
}

async function getAppliedMigrationVersions(): Promise<Set<number>> {
  const rows = await getDb().$queryRawUnsafe<{ version: number }>(
    'SELECT "version" FROM "_MigrationLedger"',
  )
  return new Set(rows.map((row: { version: number }) => row.version))
}

async function markMigrationApplied(version: number, name: string): Promise<void> {
  await getDb().$executeRawUnsafe(`
    INSERT OR IGNORE INTO "_MigrationLedger" ("version", "name")
    VALUES (${String(version)}, '${name.replace(/'/g, "''")}')
  `)
}

function isDuplicateColumnError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /duplicate column name/i.test(error.message)
}

async function getTableColumns(tableName: string): Promise<Set<string>> {
  const rows = await getDb().$queryRawUnsafe<{ name?: string }>(
    `PRAGMA table_info("${tableName.replace(/"/g, '""')}")`,
  )
  const names = rows.flatMap((row: { name?: string }) => {
    if (typeof row.name !== 'string') {
      return []
    }

    const name = row.name.trim()
    if (name.length === 0) {
      return []
    }

    return [name]
  })
  return new Set(names)
}

async function migrateCoreSchema(): Promise<void> {
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Setting" (
        "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
        "key" TEXT NOT NULL,
        "value" TEXT NOT NULL,
        "type" TEXT NOT NULL DEFAULT 'string',
        "description" TEXT,
        "userId" INTEGER,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "Setting_key_key" ON "Setting"("key")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "AuditLog" (
        "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
        "action" TEXT NOT NULL,
        "userId" INTEGER,
        "details" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `)

    // SQLite refuses to add a column with a CURRENT_TIMESTAMP default to a table that has rows.
    const settingColumns = await getTableColumns('Setting')
    await addColumnIfMissing(settingColumns, 'Setting', 'type', `"type" TEXT NOT NULL DEFAULT 'string'`)
    await addColumnIfMissing(settingColumns, 'Setting', 'description', '"description" TEXT')
    await addColumnIfMissing(settingColumns, 'Setting', 'userId', '"userId" INTEGER')
    await addColumnIfMissing(settingColumns, 'Setting', 'createdAt', `"createdAt" DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00'`)
    await addColumnIfMissing(settingColumns, 'Setting', 'updatedAt', `"updatedAt" DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00'`)

    // Phase 5: Error source connector tables
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ErrorSource" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "sourceType" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "accessTokenRef" TEXT,
        "refreshTokenRef" TEXT,
        "expiresAt" DATETIME,
        "grantedScopes" TEXT NOT NULL DEFAULT '[]',
        "configuration" TEXT NOT NULL DEFAULT '{}',
        "logLevelThreshold" TEXT NOT NULL DEFAULT 'error',
        "additionalMetadata" TEXT,
        "syncEnabled" BOOLEAN NOT NULL DEFAULT 1,
        "autoDiagnosisEnabled" BOOLEAN NOT NULL DEFAULT 0,
        "lastSyncAt" DATETIME,
        "lastSyncStatus" TEXT,
        "lastSyncError" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "ErrorSource_sourceType_idx" ON "ErrorSource"("sourceType")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "ErrorSource_syncEnabled_idx" ON "ErrorSource"("syncEnabled")
    `)
    const errorSourceColumns = await getTableColumns('ErrorSource')
    await addColumnIfMissing(errorSourceColumns, 'ErrorSource', 'logLevelThreshold', `"logLevelThreshold" TEXT NOT NULL DEFAULT 'error'`)
    await addColumnIfMissing(errorSourceColumns, 'ErrorSource', 'additionalMetadata', '"additionalMetadata" TEXT')
    await getDb().$executeRawUnsafe(`
      UPDATE "ErrorSource"
      SET "logLevelThreshold" = 'error'
      WHERE "logLevelThreshold" IS NULL OR trim("logLevelThreshold") = ''
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ErrorIssue" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "sourceId" TEXT NOT NULL,
        "externalIssueId" TEXT NOT NULL,
        "externalShortId" TEXT,
        "title" TEXT NOT NULL,
        "culprit" TEXT,
        "type" TEXT,
        "metadata" TEXT,
        "projectIdentifier" TEXT,
        "level" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'unresolved',
        "isUnhandled" BOOLEAN,
        "firstSeen" DATETIME NOT NULL,
        "lastSeen" DATETIME NOT NULL,
        "eventCount" INTEGER NOT NULL DEFAULT 1,
        "userCount" INTEGER,
        "tags" TEXT,
        "environment" TEXT,
        "release" TEXT,
        "platform" TEXT,
        "additionalMetadata" TEXT,
        "diagnosisStatus" TEXT,
        "diagnosisResult" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL,
        CONSTRAINT "ErrorIssue_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "ErrorSource" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "ErrorIssue_sourceId_externalIssueId_key" ON "ErrorIssue"("sourceId", "externalIssueId")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "ErrorIssue_source_project_idx" ON "ErrorIssue"("sourceId", "projectIdentifier")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "ErrorIssue_status_idx" ON "ErrorIssue"("status")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "ErrorIssue_lastSeen_idx" ON "ErrorIssue"("lastSeen")
    `)
    const errorIssueColumns = await getTableColumns('ErrorIssue')
    await addColumnIfMissing(errorIssueColumns, 'ErrorIssue', 'additionalMetadata', '"additionalMetadata" TEXT')
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ErrorEvent" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "sourceId" TEXT NOT NULL,
        "issueId" TEXT NOT NULL,
        "externalEventId" TEXT NOT NULL,
        "timestamp" DATETIME NOT NULL,
        "message" TEXT,
        "exceptionType" TEXT,
        "exceptionValue" TEXT,
        "exceptionMechanism" TEXT,
        "stacktrace" TEXT,
        "inAppFrames" TEXT,
        "tags" TEXT,
        "contexts" TEXT,
        "userContext" TEXT,
        "requestContext" TEXT,
        "environment" TEXT,
        "release" TEXT,
        "serverName" TEXT,
        "traceId" TEXT,
        "requestId" TEXT,
        "transactionName" TEXT,
        "additionalMetadata" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL,
        CONSTRAINT "ErrorEvent_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "ErrorSource" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT "ErrorEvent_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "ErrorIssue" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "ErrorEvent_sourceId_externalEventId_key" ON "ErrorEvent"("sourceId", "externalEventId")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "ErrorEvent_issue_timestamp_idx" ON "ErrorEvent"("issueId", "timestamp")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "ErrorEvent_traceId_idx" ON "ErrorEvent"("traceId")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "ErrorEvent_requestId_idx" ON "ErrorEvent"("requestId")
    `)
    const errorEventColumns = await getTableColumns('ErrorEvent')
    await addColumnIfMissing(errorEventColumns, 'ErrorEvent', 'additionalMetadata', '"additionalMetadata" TEXT')

}

async function migrateIncidentSchema(): Promise<void> {
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "IncidentThread" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "title" TEXT NOT NULL,
        "prompt" TEXT NOT NULL,
        "state" TEXT NOT NULL,
        "sessionId" TEXT,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL,
        "archivedAt" DATETIME,
        "deletedAt" DATETIME,
        "lastMessagePreview" TEXT
      )
    `)
    const incidentThreadColumns = await getTableColumns('IncidentThread')
    for (const column of ['sessionId', 'lastMessagePreview']) {
      await addColumnIfMissing(incidentThreadColumns, 'IncidentThread', column, `"${column}" TEXT`)
    }
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "IncidentMessage" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "threadId" TEXT NOT NULL,
        "sortOrder" INTEGER NOT NULL,
        "kind" TEXT NOT NULL,
        "text" TEXT,
        "streamText" TEXT,
        "toolCallsJson" TEXT,
        "finalText" TEXT,
        "status" TEXT,
        "errorMsg" TEXT,
        "messageJson" TEXT,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL,
        CONSTRAINT "IncidentMessage_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "IncidentThread" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )
    `)
    const incidentMessageColumns = await getTableColumns('IncidentMessage')
    await addColumnIfMissing(incidentMessageColumns, 'IncidentMessage', 'messageJson', '"messageJson" TEXT')
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "IncidentMessage_threadId_sortOrder_idx" ON "IncidentMessage"("threadId", "sortOrder")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "RunbookAuthoringProposal" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "incidentThreadId" TEXT NOT NULL,
        "artifactId" TEXT NOT NULL,
        "artifactVersion" INTEGER NOT NULL,
        "proposalJson" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "RunbookAuthoringProposal_artifactId_artifactVersion_key" ON "RunbookAuthoringProposal"("artifactId", "artifactVersion")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "RunbookAuthoringProposal_incidentThreadId_idx" ON "RunbookAuthoringProposal"("incidentThreadId")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "AgentQueuedMessage" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "incidentThreadId" TEXT NOT NULL,
        "position" INTEGER NOT NULL,
        "inputJson" TEXT NOT NULL,
        "queuedAt" TEXT NOT NULL,
        "held" INTEGER NOT NULL DEFAULT 0
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "AgentQueuedMessage_incidentThreadId_position_idx" ON "AgentQueuedMessage"("incidentThreadId", "position")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "GlobalVariable" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "key" TEXT NOT NULL,
        "value" TEXT,
        "valueRef" TEXT,
        "description" TEXT,
        "secure" INTEGER NOT NULL DEFAULT 0,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "GlobalVariable_key_key" ON "GlobalVariable"("key")
    `)
}

async function migrateRunbookSchema(): Promise<void> {
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "Runbook" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "title" TEXT NOT NULL,
        "description" TEXT NOT NULL,
        "idleTimeout" INTEGER,
        "revisionNumber" INTEGER NOT NULL DEFAULT 1,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL,
        "deletedAt" DATETIME
      )
    `)
    const runbookColumns = await getTableColumns('Runbook')
    await addColumnIfMissing(runbookColumns, 'Runbook', 'revisionNumber', '"revisionNumber" INTEGER NOT NULL DEFAULT 1')
    await addColumnIfMissing(runbookColumns, 'Runbook', 'idleTimeout', '"idleTimeout" INTEGER')
    await getDb().$executeRawUnsafe(`
      UPDATE "Runbook"
      SET "revisionNumber" = COALESCE("revisionNumber", 1)
      WHERE "revisionNumber" IS NULL OR "revisionNumber" < 1
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "RunbookAction" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "runbookId" TEXT NOT NULL,
        "sortOrder" INTEGER NOT NULL,
        "type" TEXT NOT NULL,
        "title" TEXT NOT NULL,
        "command" TEXT,
        "prompt" TEXT,
        "llmProviderKey" TEXT,
        "llmModel" TEXT,
        "url" TEXT,
        "method" TEXT,
        "headersJson" TEXT,
        "body" TEXT,
        "query" TEXT,
        "sourceId" TEXT,
        "parametersJson" TEXT,
        "logFilterJson" TEXT,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL,
        CONSTRAINT "RunbookAction_runbookId_fkey" FOREIGN KEY ("runbookId") REFERENCES "Runbook" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )
    `)
    const runbookActionColumns = await getTableColumns('RunbookAction')
    for (const column of ['llmProviderKey', 'llmModel', 'headersJson', 'body', 'sourceId', 'parametersJson', 'logFilterJson']) {
      await addColumnIfMissing(runbookActionColumns, 'RunbookAction', column, `"${column}" TEXT`)
    }
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "RunbookAction_runbookId_sortOrder_idx" ON "RunbookAction"("runbookId", "sortOrder")
    `)
}

async function migrateInvestigationSessionSchema(): Promise<void> {
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "InvestigationSession" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "runbookId" TEXT NOT NULL,
        "runbookVersionId" TEXT,
        "runbookTitle" TEXT NOT NULL,
        "runbookRevisionNumber" INTEGER,
        "runbookContextJson" TEXT,
        "runbookRequestKey" TEXT,
        "executionId" TEXT,
        "incidentThreadId" TEXT,
        "executionSnapshotJson" TEXT,
        "status" TEXT NOT NULL,
        "startedAt" DATETIME NOT NULL,
        "completedAt" DATETIME,
        "prompt" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL
      )
    `)
    const investigationSessionColumns = await getTableColumns('InvestigationSession')
    await addColumnIfMissing(investigationSessionColumns, 'InvestigationSession', 'runbookRevisionNumber', '"runbookRevisionNumber" INTEGER')
    await addColumnIfMissing(investigationSessionColumns, 'InvestigationSession', 'runbookContextJson', '"runbookContextJson" TEXT')
    await addColumnIfMissing(investigationSessionColumns, 'InvestigationSession', 'runbookRequestKey', '"runbookRequestKey" TEXT')
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "InvestigationSession_runbook_request_key"
      ON "InvestigationSession"("runbookId", "runbookRequestKey")
      WHERE "runbookRequestKey" IS NOT NULL
    `)
    await addColumnIfMissing(investigationSessionColumns, 'InvestigationSession', 'executionId', '"executionId" TEXT')
    await addColumnIfMissing(investigationSessionColumns, 'InvestigationSession', 'incidentThreadId', '"incidentThreadId" TEXT')
    await addColumnIfMissing(investigationSessionColumns, 'InvestigationSession', 'executionSnapshotJson', '"executionSnapshotJson" TEXT')
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "InvestigationSession_runbookId_idx" ON "InvestigationSession"("runbookId", "startedAt" DESC)
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "InvestigationSession_incidentThreadId_startedAt_idx" ON "InvestigationSession"("incidentThreadId", "startedAt" DESC)
    `)
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "InvestigationSession_executionId_key" ON "InvestigationSession"("executionId")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "RunbookExecutionControl" (
        "executionId" TEXT NOT NULL PRIMARY KEY,
        "ownerId" TEXT NOT NULL,
        "heartbeatAt" DATETIME NOT NULL,
        "cancelRequestedAt" DATETIME,
        "completedAt" DATETIME,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "RunbookExecutionControl_heartbeatAt_idx" ON "RunbookExecutionControl"("heartbeatAt")
    `)
}

async function migrateInvestigationRecordSchema(): Promise<void> {
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "InvestigationTraceEntry" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "investigationSessionId" TEXT NOT NULL,
        "content" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL,
        CONSTRAINT "InvestigationTraceEntry_sessionId_fkey" FOREIGN KEY ("investigationSessionId") REFERENCES "InvestigationSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "InvestigationTraceEntry_session_key" ON "InvestigationTraceEntry"("investigationSessionId")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "InvestigationToolRun" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "investigationSessionId" TEXT NOT NULL,
        "sortOrder" INTEGER NOT NULL,
        "toolCallId" TEXT NOT NULL,
        "toolName" TEXT NOT NULL,
        "state" TEXT NOT NULL,
        "output" TEXT,
        "error" TEXT,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL,
        CONSTRAINT "InvestigationToolRun_sessionId_fkey" FOREIGN KEY ("investigationSessionId") REFERENCES "InvestigationSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "InvestigationToolRun_session_sortOrder_idx" ON "InvestigationToolRun"("investigationSessionId", "sortOrder")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "InvestigationReport" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "investigationSessionId" TEXT NOT NULL,
        "content" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL,
        "updatedAt" DATETIME NOT NULL,
        CONSTRAINT "InvestigationReport_sessionId_fkey" FOREIGN KEY ("investigationSessionId") REFERENCES "InvestigationSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "InvestigationReport_session_key" ON "InvestigationReport"("investigationSessionId")
    `)
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "LegacyImportLedger" (
        "key" TEXT NOT NULL PRIMARY KEY,
        "importedAt" DATETIME NOT NULL,
        "payloadJson" TEXT
      )
    `)
}

async function migrateCompactExternalSourcePayloads(appliedVersions: Set<number>): Promise<void> {
  if (appliedVersions.has(15)) return
  // Running this twice would clear the metadata, so it must commit together with its ledger entry.
  await getDb().$transaction(async () => {
    if ((await getAppliedMigrationVersions()).has(15)) return
    await getDb().$executeRawUnsafe(`
      UPDATE "ErrorIssue"
      SET
        "metadata" = CASE
          WHEN "metadata" IS NULL OR trim("metadata") = '' THEN NULL
          WHEN json_valid("metadata") AND json_type("metadata", '$.metadata') = 'object'
            THEN json_extract("metadata", '$.metadata')
          ELSE NULL
        END,
        "additionalMetadata" = NULL
    `)
    await getDb().$executeRawUnsafe(`
      UPDATE "ErrorEvent"
      SET "additionalMetadata" = NULL
      WHERE "additionalMetadata" IS NOT NULL
    `)
    await markMigrationApplied(15, 'compact_external_source_payloads')
  })
}

const BASE_MIGRATIONS = [
  [1, 'baseline_core_schema'],
  [2, 'telemetry_diagnosis_cve_schema'],
  [3, 'job_schedule_registry_and_durability'],
  [4, 'worker_core_parity_alignment'],
  [5, 'error_source_connector_schema'],
  [6, 'error_source_log_level_threshold'],
  [7, 'diagnosis_multi_source_generalization'],
  [8, 'desktop_phase1_product_state'],
  [9, 'runbook_single_live_version_schema'],
  [10, 'runbook_external_source_action_type'],
  [11, 'runbook_diagnosis_durable_snapshots'],
  [12, 'runbook_investigation_slice_rename'],
  [13, 'runbook_global_variables'],
  [14, 'runbook_idle_timeout'],
] as const

async function markBaseMigrationsApplied(appliedVersions: Set<number>): Promise<void> {
  for (const [version, name] of BASE_MIGRATIONS) {
    if (!appliedVersions.has(version)) await markMigrationApplied(version, name)
  }
}

async function addColumnIfMissing(
  columns: Set<string>,
  tableName: string,
  columnName: string,
  definition: string,
): Promise<void> {
  if (columns.has(columnName)) return
  try {
    await getDb().$executeRawUnsafe(`
      ALTER TABLE "${tableName.replace(/"/g, '""')}" ADD COLUMN ${definition}
    `)
  } catch (error) {
    if (!isDuplicateColumnError(error)) throw error
  }
}

/** Changes every copy of the database, and leaves nothing of the old text in it. */
async function rewriteDatabaseCopies(rewrite: (copy: DbClient) => Promise<void>): Promise<void> {
  for (const copy of await listDatabaseCopies(getDatabasePath())) {
    const backup = new DbClient({ datasources: { db: { url: copy } } })
    let damaged = false
    try {
      await rewrite(backup)
      await eraseFreePages(backup)
    } catch (error) {
      if (!/^SQLITE_(CORRUPT|NOTADB|IOERR_SHORT_READ)/.test((error as { code?: string }).code ?? '')) throw error
      damaged = true
    } finally {
      await backup.$disconnect()
    }
    if (damaged) {
      await unlink(copy)
      log.warn('[database] Removed a damaged copy, because nobody can restore it:', copy)
    }
  }
}

/** Runs once, after the data source secrets moved to the credentials store. A start where it fails leaves it to the next one. */
async function eraseMovedSourceSecrets(client: DbClient): Promise<void> {
  const where = { key: SOURCE_SECRETS_ERASED_KEY }
  if ((await client.legacyImportLedger.findUnique({ where })) !== null) return
  await rewriteDatabaseCopies(clearStoredSourceSecrets)
  await eraseFreePages(client)
  const importedAt = new Date().toISOString()
  await client.legacyImportLedger.upsert({ where, update: { importedAt }, create: { ...where, importedAt } })
}

async function sealRunbookSecrets(client: DbClient, vault: RunbookSecretVault): Promise<void> {
  try {
    await sealStoredRunbookSecrets(client, vault)
    await eraseFreePages(client)
    await rewriteDatabaseCopies(async (copy) => {
      await renamePluginData(copy)
      await sealStoredRunbookSecrets(copy, vault)
    })
    await markMigrationApplied(23, 'erase_unsealed_runbook_secrets')
  } catch (error) {
    // Without a key store, or while another process reads the database, the old data stays as it is and the next start
    // tries again. Until then a run that needs one of these secrets stops and says why.
    log.warn('[database] Runbook secrets are not sealed yet:', error)
  }
}

async function migrateMcpServersSchema(): Promise<void> {
  await getDb().$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "McpServer" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "transportType" TEXT NOT NULL CHECK ("transportType" IN ('stdio', 'http', 'sse')),
      "enabled" INTEGER NOT NULL DEFAULT 1 CHECK ("enabled" IN (0, 1)),
      "eager" INTEGER NOT NULL DEFAULT 0 CHECK ("eager" IN (0, 1)),
      "configJson" TEXT NOT NULL,
      "toolPolicyJson" TEXT NOT NULL,
      "trustReadOnlyHints" INTEGER NOT NULL DEFAULT 0 CHECK ("trustReadOnlyHints" IN (0, 1)),
      "timeoutMs" INTEGER NOT NULL DEFAULT 60000 CHECK ("timeoutMs" >= 1000 AND "timeoutMs" <= 600000),
      "revision" INTEGER NOT NULL DEFAULT 1 CHECK ("revision" >= 1),
      "lastStatus" TEXT,
      "lastError" TEXT,
      "lastToolCount" INTEGER NOT NULL DEFAULT 0,
      "lastSyncedAt" TEXT,
      "createdAt" TEXT NOT NULL,
      "updatedAt" TEXT NOT NULL
    )
  `)
  await getDb().$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "McpServer_name_key" ON "McpServer"("name")
  `)
  await getDb().$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "McpServer_enabled_idx" ON "McpServer"("enabled")
  `)
}

async function runMigrations(client: DbClient, vault: RunbookSecretVault): Promise<void> {
  await ensureMigrationLedger()
  const appliedVersions = await getAppliedMigrationVersions()
  if (appliedVersions.has(DATABASE_SCHEMA_VERSION)) return
  try {
    await migrateCoreSchema()
    await migrateIncidentSchema()
    await migrateRunbookSchema()
    await migrateInvestigationSessionSchema()
    await migrateInvestigationRecordSchema()
    await markBaseMigrationsApplied(appliedVersions)
    await migrateCompactExternalSourcePayloads(appliedVersions)
    await markMigrationApplied(16, 'runbook_execution_control_plane')
    await getDb().$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "RunbookExecutionEventJournal" (
        "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
        "executionId" TEXT NOT NULL,
        "eventId" TEXT NOT NULL,
        "resultId" TEXT NOT NULL,
        "expectedSnapshotVersion" INTEGER NOT NULL,
        "acceptedSnapshotVersion" INTEGER NOT NULL,
        "acceptedAt" DATETIME NOT NULL
      )
    `)
    await getDb().$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "RunbookExecutionEventJournal_execution_event_key"
      ON "RunbookExecutionEventJournal"("executionId", "eventId")
    `)
    await markMigrationApplied(17, 'runbook_execution_event_journal')
    await getDb().retireLegacyTables(archiveRetiredDesktopData)
    if (!appliedVersions.has(19)) await markMigrationApplied(19, 'remove_retired_persistence')
    await renamePluginData(client)
    await ensureConnectorStorageSchema(getDb())
    await markMigrationApplied(18, 'generic_connector_storage')
    await markMigrationApplied(20, 'incident_messages_and_agent_queue')
    if (!appliedVersions.has(21)) {
      await purgeFailedRunbookAuthoringAttempts()
      await markMigrationApplied(21, 'purge_failed_authoring_attempts')
    }
    await migrateMcpServersSchema()
    if (!appliedVersions.has(23)) await sealRunbookSecrets(client, vault)
    // Without 23 the next start must run this again to seal the secrets.
    if ((await getAppliedMigrationVersions()).has(23)) {
      await markMigrationApplied(24, 'repair_setting_columns')
      await markMigrationApplied(25, 'connector_names')
      await markMigrationApplied(26, 'mcp_servers_registry')
    }
    await getDb().$executeRawUnsafe(`PRAGMA user_version = ${String(DATABASE_SCHEMA_VERSION)}`)

    log.info('[database] Schema tables ensured')
  } catch (error) {
    log.error('[database] Failed to ensure schema tables:', error)
    throw error
  }
}

export function getDatabase(): DbClient {
  if (db === null) {
    throw new Error('Database not initialized. Call initializeDatabase() first.')
  }
  return db
}

export async function resetDatabase(): Promise<void> {
  const client = db ?? await initializeDatabase()
  const seeders = getConfiguredSeeders()
  const tableRows = await client.$queryRawUnsafe<{ name?: string }>(`
    SELECT "name"
    FROM sqlite_master
    WHERE "type" = 'table'
      AND "name" NOT LIKE 'sqlite_%'
      AND "name" != '_MigrationLedger'
    ORDER BY "name" ASC
  `)
  const tableNames = tableRows.map((row) => (row.name ?? '').trim()).filter((name) => name !== '')

  await client.$executeRawUnsafe('PRAGMA foreign_keys = OFF')
  try {
    for (const tableName of tableNames) {
      const escapedTableName = tableName.replace(/"/g, '""')
      await client.$executeRawUnsafe(`DELETE FROM "${escapedTableName}"`)
    }
    await client.$executeRawUnsafe('DELETE FROM sqlite_sequence')
  } finally {
    await client.$executeRawUnsafe('PRAGMA foreign_keys = ON')
  }

  await seeders.seedDefaults(client)
  await client.$executeRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE)')
  log.warn('[database] Reset local SQLite data in-place', { databasePath: getDatabasePath() })
}

export async function closeDatabase(): Promise<void> {
  if (db !== null) {
    await db.$disconnect()
    db = null
    log.info('[database] Disconnected from SQLite')
  }
}
