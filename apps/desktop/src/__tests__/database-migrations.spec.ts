import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  closeDatabase,
  configureDesktopDatabaseRuntime,
  getDatabase,
  initializeDatabase,
} from '@bitsentry-ce/desktop-cli/runtime/database-index'
import { migrateLegacySqliteErrorSourceCredentials } from '@bitsentry-ce/desktop-cli/runtime/error-source-credentials-store'
import { LocalConnectorCredentialsStore } from '@bitsentry-ce/desktop-cli/runtime/connector-credentials-store'
import { setRuntimeUserDataPath } from '@bitsentry-ce/desktop-cli/runtime/runtime-paths'
import { SqliteAgentQueueStore } from '@bitsentry-ce/core/features/agent-runtime'
import { createDesktopDatabaseSeeders } from '@bitsentry-ce/core/features/desktop/create-desktop-database-seeders'

const { default: Database } = await import('better-sqlite3')
const CURRENT_SCHEMA_VERSION = 26
const tempDirectories: string[] = []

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
  const sqlite = new Database(databasePath)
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

/** A database whose first migration step fails ("Setting" has no "key"), with its rows still in the write-ahead log. */
function openUnmigratable(databasePath: string): InstanceType<typeof Database> {
  const sqlite = new Database(databasePath)
  sqlite.pragma('journal_mode = WAL')
  sqlite.exec(`
    CREATE TABLE "Setting" ("id" INTEGER PRIMARY KEY);
    CREATE TABLE "Kept" ("value" TEXT);
    INSERT INTO "Kept" VALUES ('newest');
  `)
  return sqlite
}

function readDatabase(databasePath: string) {
  const sqlite = new Database(databasePath)
  const kept = sqlite.prepare('SELECT "value" FROM "Kept"').pluck().all()
  const migrated = sqlite.prepare(`SELECT count(*) FROM sqlite_master WHERE "name" = '_MigrationLedger'`).pluck().get()
  sqlite.close()
  return { kept, migrated }
}

async function replacedDatabases(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.includes('before-restore'))
}

async function countFilesWith(directory: string, text: string): Promise<number> {
  const files = (await readdir(directory, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
  const contents = await Promise.all(files.map((file) => readFile(path.join(file.parentPath, file.name), 'latin1')))
  return contents.filter((content) => content.includes(text)).length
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

describe('desktop SQLite upgrades', () => {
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
    await getDatabase().setting.upsert({ where: { key: 'retained.setting' }, update: { value: 'changed' }, create: { key: 'retained.setting', value: 'changed' } })
    expect(await getDatabase().setting.findUnique({ where: { key: 'retained.setting' } })).toMatchObject({ value: 'changed' })
    expect(firstVersions).toEqual(Array.from({ length: CURRENT_SCHEMA_VERSION }, (_, index) => index + 1))
    expect(firstUserVersion[0]?.user_version).toBe(CURRENT_SCHEMA_VERSION)
    expect(await getDatabase().$queryRawUnsafe(`
      SELECT name FROM sqlite_master WHERE type = 'table'
      AND name IN ('ConnectorConnection', 'ExternalResource', 'ResourceLink', 'ConnectorOperation', 'ConnectorDelivery', 'McpServer')
      ORDER BY name
    `)).toEqual([
      { name: 'ConnectorConnection' },
      { name: 'ConnectorDelivery' },
      { name: 'ConnectorOperation' },
      { name: 'ExternalResource' },
      { name: 'McpServer' },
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

    const sqlite = new Database(databasePath)
    sqlite.exec(`
      DROP TABLE "ConnectorDelivery";
      DROP TABLE "ConnectorOperation";
      DROP TABLE "ResourceLink";
      DROP TABLE "ExternalResource";
      DROP TABLE "ConnectorConnection";
      DROP TABLE "AgentQueuedMessage";
      DROP TABLE "McpServer";
      ALTER TABLE "Setting" DROP COLUMN "updatedAt";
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
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('AgentQueuedMessage', 'ConnectorConnection', 'McpServer') ORDER BY name`,
    )).toEqual([{ name: 'AgentQueuedMessage' }, { name: 'ConnectorConnection' }, { name: 'McpServer' }])
    const where = { key: 'retained.setting' }
    expect(await getDatabase().setting.update({ where, data: { value: 'changed' } })).toMatchObject({ value: 'changed' })
  })

  it('purges failed authoring shells once on upgrade without removing user tombstones', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    await initializeDatabase()
    await closeDatabase()

    const sqlite = new Database(databasePath)
    sqlite.exec(`
      INSERT INTO "Runbook" ("id", "title", "description", "revisionNumber", "createdAt", "updatedAt", "deletedAt") VALUES
        ('failed-authoring-shell', 'Failed authoring shell', '', 1, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:01.000Z', '2026-08-01T00:00:01.000Z'),
        ('user-tombstone', 'User deleted runbook', '', 1, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:01.000Z', '2026-08-01T00:00:02.000Z');
      INSERT INTO "RunbookAction" ("id", "runbookId", "sortOrder", "type", "title", "createdAt", "updatedAt") VALUES
        ('failed-authoring-action', 'failed-authoring-shell', 0, 'shell', 'Leftover action', '2026-08-01T00:00:01.000Z', '2026-08-01T00:00:01.000Z');
      DELETE FROM "_MigrationLedger" WHERE "version" >= 21;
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

    const sqlite = new Database(databasePath)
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

  it('seals stored runbook secrets, also after a crash, and leaves none in any file', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    await initializeDatabase()
    await closeDatabase()
    const login = '{"host":"db.example.test","password":"fake-login-1"}'
    const proposalLogin = JSON.stringify({ privateKey: 'fake-login-2\nsecond "line"' })
    const proposal = JSON.stringify({ targetRevisionHash: JSON.stringify({ actions: [{ connectorAuth: login }] }), proposedRunbook: { actions: [{ connectorAuth: proposalLogin }] } })
    const onlyInMessage = JSON.stringify({ actions: [{ connectorAuth: '{"password":"fake-login-3"}' }] })
    const sqlite = new Database(databasePath)
    sqlite.exec(`
      DROP TRIGGER IF EXISTS "refuse_older_versions";
      INSERT INTO "Runbook" ("id", "title", "description", "revisionNumber", "createdAt", "updatedAt") VALUES ('r1', 'Runbook', '', 1, '2026-08-01', '2026-08-01');
      INSERT INTO "RunbookAction" ("id", "runbookId", "sortOrder", "type", "title", "url", "createdAt", "updatedAt") VALUES ('a1', 'r1', 0, 'connector', 'Query', '${login}', '2026-08-01', '2026-08-01');
      INSERT INTO "GlobalVariable" ("id", "key", "value", "secure", "createdAt", "updatedAt") VALUES ('g1', 'TOKEN', 'fake-global-1', 1, '2026-08-01', '2026-08-01');
      INSERT INTO "InvestigationSession" ("id", "runbookId", "runbookTitle", "runbookContextJson", "executionSnapshotJson", "status", "startedAt", "prompt", "createdAt", "updatedAt")
        VALUES ('s1', 'r1', 'Runbook', '${JSON.stringify({ actions: [{ title: 'Query', connectorAuth: login }] })}', '{"output":"connected with fake-login-1"}', 'completed', '2026-08-01', '', '2026-08-01', '2026-08-01');
      INSERT INTO "RunbookAuthoringProposal" ("id", "incidentThreadId", "artifactId", "artifactVersion", "proposalJson", "createdAt", "updatedAt") VALUES ('p1', 'i1', 'p1', 1, '${proposal}', '2026-08-01', '2026-08-01');
      INSERT INTO "AgentQueuedMessage" ("id", "incidentThreadId", "position", "inputJson", "queuedAt") VALUES ('q1', 'i1', 0, '${JSON.stringify({ message: proposal, output: onlyInMessage })}', '2026-08-01');
      DELETE FROM "_MigrationLedger" WHERE "version" > 21;
    `)
    await mkdir(path.join(directory, 'db-backups'))
    sqlite.exec(`VACUUM INTO '${path.join(directory, 'db-backups', 'bitsentry-2026.sqlite')}'`)
    sqlite.exec(`VACUUM INTO '${databasePath}.before-restore-2026Z'`)
    sqlite.close()
    const copy = await readFile(path.join(directory, 'db-backups', 'bitsentry-2026.sqlite'))
    await writeFile(path.join(directory, 'db-backups', 'bitsentry-2027.sqlite'), copy.subarray(0, copy.length - 5000))
    const seal = vi.spyOn(LocalConnectorCredentialsStore.prototype, 'sealPayload')
      .mockResolvedValueOnce('keyring:v1:Zmlyc3Q=').mockRejectedValueOnce(new Error('The app stopped here'))
    const readLogin = () => getDatabase().$queryRawUnsafe<{ url: string }>('SELECT "url" FROM "RunbookAction"')

    await initializeDatabase()
    expect(await readLogin()).toEqual([{ url: login }])
    await closeDatabase()

    seal.mockResolvedValue('keyring:v1:c2VhbGVk')
    await initializeDatabase()
    const [{ url }] = await readLogin()
    expect(JSON.parse(url)).toEqual({ host: 'db.example.test', password: 'keyring:v1:c2VhbGVk' })
    const [saved] = await getDatabase().$queryRawUnsafe<{ proposalJson: string }>('SELECT "proposalJson" FROM "RunbookAuthoringProposal"')
    expect((JSON.parse(saved.proposalJson) as { targetRevisionHash: string }).targetRevisionHash).toBe(JSON.stringify({ actions: [{ connectorAuth: url }] }))
    await expect(getDatabase().$executeRawUnsafe(`INSERT INTO "Setting" ("key", "value") VALUES ('session.lockState', 'locked')`))
      .rejects.toThrow()
    await closeDatabase()
    seal.mockRestore()

    expect(await countFilesWith(directory, 'fake-login-') + await countFilesWith(directory, 'fake-global-1')).toBe(0)
    expect(await countFilesWith(directory, 'keyring:v1:c2VhbGVk')).toBe(3)
  })

  it('leaves no moved data source secret in the database or its copies', async () => {
    const { directory } = await makeDatabaseDirectory()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)
    await initializeDatabase()
    await getDatabase().errorSource.create({ data: {
      id: 's1', sourceType: 'posthog', name: 'PostHog', accessTokenRef: 'fake-source-token', refreshTokenRef: null, grantedScopes: '[]', logLevelThreshold: 'error',
      configuration: JSON.stringify({ oauthClientId: 'client', oauthClientSecret: 'fake-source-secret' }),
    } })
    await mkdir(path.join(directory, 'db-backups'))
    await getDatabase().$backup(path.join(directory, 'db-backups', 'bitsentry-2026.sqlite'))
    const set = vi.fn(async () => {})
    const store = { get: async () => ({ accessToken: null, refreshToken: null }), set, clear: async () => {} }

    await migrateLegacySqliteErrorSourceCredentials(getDatabase(), store)
    await closeDatabase()

    expect(set).toHaveBeenCalledWith('s1', { accessToken: 'fake-source-token', refreshToken: null, clientSecret: 'fake-source-secret' })
    expect(await countFilesWith(directory, 'fake-source-')).toBe(0)
    const copy = new Database(path.join(directory, 'db-backups', 'bitsentry-2026.sqlite'))
    expect(copy.prepare('SELECT "configuration" FROM "ErrorSource"').pluck().all()).toEqual(['{"oauthClientId":"client"}'])
    copy.close()
  })

  it('fails closed and releases the database client when migration initialization fails', async () => {
    const { directory, databasePath } = await makeDatabaseDirectory()
    const sqlite = new Database(databasePath)
    sqlite.exec('CREATE TABLE "Setting" ("id" INTEGER PRIMARY KEY);')
    sqlite.close()
    configureNoopSeeders()
    setRuntimeUserDataPath(directory)

    await expect(initializeDatabase()).rejects.toThrow()
    expect(() => getDatabase()).toThrow('Database not initialized')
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
    await expect(initializeDatabase()).rejects.toThrow()
    const sqlite = new Database(databasePath)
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

      await expect(initializeDatabase()).rejects.toThrow()

      expect(readDatabase(databasePath).kept).toEqual(['newest'])
      expect(await replacedDatabases(directory)).toEqual([])
    })

    it('restores nothing while another process writes to the database or has it open', async () => {
      const { directory, databasePath } = await makeDatabaseDirectory()
      const other = openUnmigratable(databasePath)
      configureNoopSeeders()
      setRuntimeUserDataPath(directory)

      other.exec('BEGIN IMMEDIATE; INSERT INTO "Kept" VALUES (\'later\')')
      await expect(initializeDatabase()).rejects.toThrow()
      other.exec('COMMIT')
      await expect(initializeDatabase()).rejects.toThrow()
      other.close()

      expect(readDatabase(databasePath).kept).toEqual(['newest', 'later'])
      expect(await replacedDatabases(directory)).toEqual([])
    })
  })
})
