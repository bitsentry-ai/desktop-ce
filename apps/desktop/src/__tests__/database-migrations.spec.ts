import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  closeDatabase,
  configureDesktopDatabaseRuntime,
  getDatabase,
  initializeDatabase,
} from '@bitsentry-ce/desktop-cli/runtime/database-index'
import { setRuntimeUserDataPath } from '@bitsentry-ce/desktop-cli/runtime/runtime-paths'
import { SqliteAgentQueueStore } from '@bitsentry-ce/core/features/agent-runtime'
import { createDesktopDatabaseSeeders } from '@bitsentry-ce/core/features/desktop/create-desktop-database-seeders'

type BetterSqlite3Constructor = typeof import('better-sqlite3')

const CURRENT_SCHEMA_VERSION = 21
const tempDirectories: string[] = []
let Database: BetterSqlite3Constructor | undefined
let nativeModuleWarning: string | undefined

try {
  ({ default: Database } = await import('better-sqlite3'))
  const probe = new Database(':memory:')
  probe.close()
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (!/NODE_MODULE_VERSION|was compiled against a different Node\.js version/i.test(message)) {
    throw error
  }

  nativeModuleWarning = [
    'Skipping desktop SQLite migration specs because better-sqlite3 was built for Electron, not the Node runtime used by Vitest.',
    'Fix with: pnpm rebuild better-sqlite3',
    `Native loader error: ${message}`,
  ].join('\n')
  console.warn(nativeModuleWarning)
  Database = undefined
}

vi.setConfig({ testTimeout: 30_000 })

async function makeDatabaseDirectory(): Promise<{ directory: string; databasePath: string }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-db-upgrade-'))
  tempDirectories.push(directory)
  return { directory, databasePath: path.join(directory, 'bitsentry.db') }
}

function configureNoopSeeders(): void {
  configureDesktopDatabaseRuntime({
    seedDefaults: vi.fn(async () => {}),
  })
}

function prepareOldestSupportedFixture(databasePath: string): void {
  const sqlite = newDatabase(databasePath)
  sqlite.exec(`
    CREATE TABLE "Setting" (
      "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
      "key" TEXT NOT NULL,
      "value" TEXT NOT NULL
    );
    INSERT INTO "Setting" ("key", "value") VALUES ('retained.setting', 'retained-value');
    PRAGMA user_version = 0;
  `)
  sqlite.close()
}

function newDatabase(databasePath: string): InstanceType<BetterSqlite3Constructor> {
  if (Database === undefined) {
    throw new Error(nativeModuleWarning ?? 'better-sqlite3 failed to load')
  }
  return new Database(databasePath)
}

/** A database whose first migration step fails ("Setting" has no "key"), with its rows still in the write-ahead log. */
function openUnmigratable(databasePath: string): InstanceType<BetterSqlite3Constructor> {
  const sqlite = newDatabase(databasePath)
  sqlite.pragma('journal_mode = WAL')
  sqlite.exec(`
    CREATE TABLE "Setting" ("id" INTEGER PRIMARY KEY);
    CREATE TABLE "Kept" ("value" TEXT);
    INSERT INTO "Kept" VALUES ('newest');
  `)
  return sqlite
}

function readDatabase(databasePath: string) {
  const sqlite = newDatabase(databasePath)
  const kept = sqlite.prepare('SELECT "value" FROM "Kept"').pluck().all()
  const migrated = sqlite.prepare(`SELECT count(*) FROM sqlite_master WHERE "name" = '_MigrationLedger'`).pluck().get()
  sqlite.close()
  return { kept, migrated }
}

async function replacedDatabases(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.includes('before-restore'))
}

async function migrationLedgerVersions(): Promise<number[]> {
  const rows = await getDatabase().$queryRawUnsafe<{ version: number }>(
    'SELECT "version" FROM "_MigrationLedger" ORDER BY "version" ASC',
  )
  return rows.map((row) => row.version)
}

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeDatabase()
  setRuntimeUserDataPath(null)
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, {
    recursive: true,
    force: true,
  })))
})

describe.skipIf(Database === undefined)('desktop SQLite upgrades', () => {
  it('upgrades the oldest supported fixture, preserves data, and reopens idempotently', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    prepareOldestSupportedFixture(databasePath)
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)

    await initializeDatabase()
    const retainedRows = await getDatabase().$queryRawUnsafe<{ value: string }>(
      'SELECT "value" FROM "Setting" WHERE "key" = \'retained.setting\'',
    )
    const firstVersions = await migrationLedgerVersions()
    const firstUserVersion = await getDatabase().$queryRawUnsafe<{ user_version: number }>(
      'PRAGMA user_version',
    )

    expect(retainedRows).toEqual([{ value: 'retained-value' }])
    expect(firstVersions).toEqual(Array.from({ length: CURRENT_SCHEMA_VERSION }, (_, index) => index + 1))
    expect(firstUserVersion[0]?.user_version).toBe(CURRENT_SCHEMA_VERSION)
    expect(await getDatabase().$queryRawUnsafe(`
      SELECT name FROM sqlite_master WHERE type = 'table'
      AND name IN ('IntegrationConnection', 'ExternalResource', 'ResourceLink', 'IntegrationOperation', 'IntegrationDelivery')
      ORDER BY name
    `)).toEqual([
      { name: 'ExternalResource' },
      { name: 'IntegrationConnection' },
      { name: 'IntegrationDelivery' },
      { name: 'IntegrationOperation' },
      { name: 'ResourceLink' },
    ])

    await closeDatabase()
    await initializeDatabase()

    expect(await migrationLedgerVersions()).toEqual(firstVersions)
  })

  it('keeps a queued agent message across a restart', async () => {
    const { directory } = await makeDatabaseDirectory()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    await initializeDatabase()
    await new SqliteAgentQueueStore(getDatabase()).save('incident-1', {
      held: true,
      messages: [{ id: 'queued-1', input: { message: 'Then check memory.' }, queuedAt: '2026-10-19T10:00:00.000Z' }],
    })
    await closeDatabase()

    await initializeDatabase()

    expect(await new SqliteAgentQueueStore(getDatabase()).load('incident-1')).toEqual({
      held: true,
      messages: [{ id: 'queued-1', input: { message: 'Then check memory.' }, queuedAt: '2026-10-19T10:00:00.000Z' }],
    })
  })

  it('applies the immediately previous migration exactly once', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    prepareOldestSupportedFixture(databasePath)
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    await initializeDatabase()
    await closeDatabase()

    const sqlite = newDatabase(databasePath)
    sqlite.exec(`
      DROP TABLE "IntegrationDelivery";
      DROP TABLE "IntegrationOperation";
      DROP TABLE "ResourceLink";
      DROP TABLE "ExternalResource";
      DROP TABLE "IntegrationConnection";
      DROP TABLE "AgentQueuedMessage";
      DELETE FROM "_MigrationLedger" WHERE "version" = ${String(CURRENT_SCHEMA_VERSION)};
      PRAGMA user_version = ${String(CURRENT_SCHEMA_VERSION - 1)};
    `)
    sqlite.close()

    await initializeDatabase()
    expect(await migrationLedgerVersions()).toEqual(
      Array.from({ length: CURRENT_SCHEMA_VERSION }, (_, index) => index + 1),
    )
    expect(await getDatabase().$queryRawUnsafe(
      'SELECT "value" FROM "Setting" WHERE "key" = \'retained.setting\'',
    )).toEqual([{ value: 'retained-value' }])
    expect(await getDatabase().$queryRawUnsafe(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('AgentQueuedMessage', 'IntegrationConnection') ORDER BY name`,
    )).toEqual([{ name: 'AgentQueuedMessage' }, { name: 'IntegrationConnection' }])
  })

  it('purges failed authoring shells once on upgrade without removing user tombstones', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    await initializeDatabase()
    await closeDatabase()

    const sqlite = newDatabase(databasePath)
    sqlite.exec(`
      INSERT INTO "Runbook" ("id", "title", "description", "revisionNumber", "createdAt", "updatedAt", "deletedAt") VALUES
        ('failed-authoring-shell', 'Failed authoring shell', '', 1, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:01.000Z', '2026-08-01T00:00:01.000Z'),
        ('user-tombstone', 'User deleted runbook', '', 1, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:01.000Z', '2026-08-01T00:00:02.000Z');
      INSERT INTO "RunbookAction" ("id", "runbookId", "sortOrder", "type", "title", "createdAt", "updatedAt") VALUES
        ('failed-authoring-action', 'failed-authoring-shell', 0, 'shell', 'Leftover action', '2026-08-01T00:00:01.000Z', '2026-08-01T00:00:01.000Z');
      DELETE FROM "_MigrationLedger" WHERE "version" = ${String(CURRENT_SCHEMA_VERSION)};
      PRAGMA user_version = ${String(CURRENT_SCHEMA_VERSION - 1)};
    `)
    sqlite.close()

    await initializeDatabase()
    const remainingRunbooks = await getDatabase().$queryRawUnsafe<{ id: string }>(
      'SELECT "id" FROM "Runbook" ORDER BY "id" ASC',
    )
    const remainingActions = await getDatabase().$queryRawUnsafe<{ id: string }>(
      'SELECT "id" FROM "RunbookAction" ORDER BY "id" ASC',
    )

    expect(remainingRunbooks).toEqual([{ id: 'user-tombstone' }])
    expect(remainingActions).toEqual([])

    await getDatabase().$executeRawUnsafe(`
      INSERT INTO "Runbook" ("id", "title", "description", "revisionNumber", "createdAt", "updatedAt", "deletedAt") VALUES
        ('same-millisecond-delete', 'Deleted by the user', '', 1, '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:01.000Z', '2026-08-02T00:00:01.000Z')
    `)
    await closeDatabase()
    await initializeDatabase()

    expect(await getDatabase().$queryRawUnsafe<{ id: string }>(
      'SELECT "id" FROM "Runbook" ORDER BY "id" ASC',
    )).toEqual([{ id: 'same-millisecond-delete' }, { id: 'user-tombstone' }])
  })

  it('keeps legacy job, runbook version, and telemetry tables intact on upgrade so older builds can still open the database', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    await initializeDatabase()
    await closeDatabase()

    const sqlite = newDatabase(databasePath)
    sqlite.exec(`
      CREATE TABLE "JobRun" ("id" TEXT NOT NULL PRIMARY KEY, "status" TEXT NOT NULL);
      CREATE TABLE "JobSchedule" ("id" TEXT NOT NULL PRIMARY KEY, "cron" TEXT NOT NULL);
      CREATE TABLE "RunbookVersion" ("id" TEXT NOT NULL PRIMARY KEY, "runbookId" TEXT NOT NULL, "actionsJson" TEXT NOT NULL);
      CREATE TABLE "TelemetryEntry" ("id" TEXT NOT NULL PRIMARY KEY, "message" TEXT NOT NULL);
      CREATE TABLE "DiagnosisEntry" ("id" TEXT NOT NULL PRIMARY KEY, "summary" TEXT NOT NULL);
      INSERT INTO "JobRun" ("id", "status") VALUES ('job-1', 'completed');
      INSERT INTO "TelemetryEntry" ("id", "message") VALUES ('telemetry-1', 'kept');
      INSERT INTO "DiagnosisEntry" ("id", "summary") VALUES ('diagnosis-1', 'kept');
      DELETE FROM "_MigrationLedger" WHERE "version" = ${String(CURRENT_SCHEMA_VERSION)};
      PRAGMA user_version = ${String(CURRENT_SCHEMA_VERSION - 1)};
    `)
    sqlite.close()

    await initializeDatabase()
    const tables = await getDatabase().$queryRawUnsafe<{ name: string }>(
      `SELECT "name" FROM sqlite_master WHERE type = 'table' AND "name" IN ('JobRun', 'JobSchedule', 'RunbookVersion', 'TelemetryEntry', 'DiagnosisEntry') ORDER BY "name" ASC`,
    )

    expect(tables).toEqual([
      { name: 'DiagnosisEntry' },
      { name: 'JobRun' },
      { name: 'JobSchedule' },
      { name: 'RunbookVersion' },
      { name: 'TelemetryEntry' },
    ])
    expect(await getDatabase().$queryRawUnsafe<{ id: string }>('SELECT "id" FROM "JobRun"'))
      .toEqual([{ id: 'job-1' }])
    expect(await getDatabase().$queryRawUnsafe<{ id: string }>('SELECT "id" FROM "TelemetryEntry"'))
      .toEqual([{ id: 'telemetry-1' }])
    expect(await getDatabase().$queryRawUnsafe<{ id: string }>('SELECT "id" FROM "DiagnosisEntry"'))
      .toEqual([{ id: 'diagnosis-1' }])
  })

  it('seeds the default llm provider once without overwriting a saved choice', async () => {
    const { directory } = await makeDatabaseDirectory()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    await initializeDatabase()
    const { seedDefaults } = createDesktopDatabaseSeeders({
      defaultLlmProvider: 'claude-code',
      logger: { info: vi.fn(), error: vi.fn() },
    })
    const readProvider = () => getDatabase().$queryRawUnsafe<{ value: string }>(
      `SELECT "value" FROM "Setting" WHERE "key" = 'llm.provider'`,
    )

    await seedDefaults(getDatabase())
    expect(await readProvider()).toEqual([{ value: 'claude-code' }])

    await getDatabase().$executeRawUnsafe(`UPDATE "Setting" SET "value" = 'codex' WHERE "key" = 'llm.provider'`)
    await seedDefaults(getDatabase())
    expect(await readProvider()).toEqual([{ value: 'codex' }])
  })

  it('fails closed and releases the database client when migration initialization fails', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    const sqlite = newDatabase(databasePath)
    sqlite.exec('CREATE TABLE "Setting" ("id" INTEGER PRIMARY KEY);')
    sqlite.close()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)

    await expect(initializeDatabase()).rejects.toThrow()
    expect(() => getDatabase()).toThrow('Database not initialized')
  })

  it('opens once another process lets go of a lock held longer than SQLite waits', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    const other = newDatabase(databasePath)
    other.pragma('locking_mode = EXCLUSIVE')
    other.exec('CREATE TABLE "Kept" ("value" TEXT)')
    // SQLite's own wait blocks this thread, so the lock is only released after that wait failed.
    setTimeout(() => other.close(), 1000)

    await initializeDatabase()

    expect(await migrationLedgerVersions()).toContain(CURRENT_SCHEMA_VERSION)
  })

  it('keeps issue metadata when the compaction step was cut off after its update', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    await initializeDatabase()
    await getDatabase().$executeRawUnsafe(`
      INSERT INTO "ErrorSource" ("id", "sourceType", "name", "updatedAt") VALUES ('source-1', 'sentry', 'Source', '2026-08-01');
      INSERT INTO "ErrorIssue" ("id", "sourceId", "externalIssueId", "title", "level", "firstSeen", "lastSeen", "updatedAt", "metadata")
        VALUES ('issue-1', 'source-1', 'external-1', 'Issue', 'error', '2026-08-01', '2026-08-01', '2026-08-01', '{"metadata":{"file":"app.ts"}}');
      DELETE FROM "_MigrationLedger" WHERE "version" IN (15, ${String(CURRENT_SCHEMA_VERSION)});
      CREATE TRIGGER "CutOff" BEFORE INSERT ON "_MigrationLedger" WHEN NEW."version" = 15 BEGIN SELECT RAISE(ABORT, 'cut off'); END;
    `)
    await closeDatabase()
    await expect(initializeDatabase()).rejects.toThrow('cut off')
    const sqlite = newDatabase(databasePath)
    sqlite.exec('DROP TRIGGER "CutOff"')
    sqlite.close()

    await initializeDatabase()

    expect(await getDatabase().$queryRawUnsafe('SELECT "metadata" FROM "ErrorIssue"')).toEqual([{ metadata: '{"file":"app.ts"}' }])
  })

  describe('with database backups on', () => {
    beforeEach(() => { vi.stubEnv('BITSENTRY_ENABLE_DB_BACKUPS', 'true') })

    it('puts the copy of this start back after a failed migration and keeps the replaced database', async () => {
      const { directory, databasePath } = await makeDatabaseDirectory()
      const crashed = openUnmigratable(`${databasePath}.crashed`)
      await copyFile(`${databasePath}.crashed`, databasePath)
      await copyFile(`${databasePath}.crashed-wal`, `${databasePath}-wal`)
      crashed.close()
      configureNoopSeeders()
      setRuntimeUserDataPath(directory)

      const failure = await initializeDatabase().then(() => '', (error: unknown) => String(error))

      const [replaced = ''] = await replacedDatabases(directory)
      expect(failure).toContain(path.join(directory, replaced))
      expect(readDatabase(databasePath)).toEqual({ kept: ['newest'], migrated: 0 })
      expect(readDatabase(path.join(directory, replaced))).toEqual({ kept: ['newest'], migrated: 1 })
    })

    it('restores nothing when the start fails after the migrations', async () => {
      const { directory, databasePath } = await makeDatabaseDirectory()
      setRuntimeUserDataPath(directory)
      configureNoopSeeders()
      await initializeDatabase()
      await closeDatabase()
      configureDesktopDatabaseRuntime({
        seedDefaults: async (client) => {
          await client.$executeRawUnsafe('CREATE TABLE "Kept" ("value" TEXT); INSERT INTO "Kept" VALUES (\'newest\')')
          throw new Error('unrelated')
        },
      })

      await expect(initializeDatabase()).rejects.toThrow('unrelated')

      expect(readDatabase(databasePath).kept).toEqual(['newest'])
      expect(await replacedDatabases(directory)).toEqual([])
    })

    it('restores nothing while another process writes to the database or has it open', async () => {
      const { directory, databasePath } = await makeDatabaseDirectory()
      const other = openUnmigratable(databasePath)
      configureNoopSeeders()
      setRuntimeUserDataPath(directory)

      other.exec('BEGIN IMMEDIATE; INSERT INTO "Kept" VALUES (\'later\')')
      await expect(initializeDatabase()).rejects.toThrow('another BitSentry window or command is using it')
      other.exec('COMMIT')
      await expect(initializeDatabase()).rejects.toThrow('It was left as it is')
      other.close()

      expect(readDatabase(databasePath).kept).toEqual(['newest', 'later'])
      expect(await replacedDatabases(directory)).toEqual([])
    })
  })
})
