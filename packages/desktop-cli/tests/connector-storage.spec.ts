import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDesktopStateHandlers, saveIncidentThreadMessages } from '@bitsentry-ce/core/features/desktop-state/desktop-state.handlers'
import { DbClient } from '@bitsentry-ce/core/features/desktop/desktop-database-client'
import { ensureConnectorStorageSchema } from '../src/runtime/ensureConnectorStorageSchema.js'
import { DesktopConnectorOperationStore } from '../src/runtime/connector-operation-store.js'

describe('generic SQLite connector storage', () => {
  it('rolls back a failed schema upgrade and retries without losing legacy data', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'connector-upgrade-'))
    const db = new DbClient({ datasources: { db: { url: `file:${path.join(directory, 'profile.db')}` } } })
    try {
      await db.$executeRawUnsafe(`
        CREATE TABLE "Setting" (key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO "Setting" VALUES ('retained.setting', 'retained-value');
        CREATE TABLE "ResourceLink" (id TEXT PRIMARY KEY);
      `)
      await expect(ensureConnectorStorageSchema(db)).rejects.toThrow()
      expect(await db.$queryRaw(`SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('ConnectorConnection', 'ExternalResource') ORDER BY name`)).toEqual([])
      expect(await db.$queryRaw('SELECT key, value FROM "Setting"')).toEqual([
        { key: 'retained.setting', value: 'retained-value' },
      ])
      await db.$executeRawUnsafe('DROP TABLE "ResourceLink"')
      await ensureConnectorStorageSchema(db)
      await ensureConnectorStorageSchema(db)
      expect(await db.$queryRaw(`SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('ConnectorConnection', 'ExternalResource', 'ResourceLink', 'ConnectorOperation', 'ConnectorDelivery')
        ORDER BY name`)).toEqual([
        { name: 'ConnectorConnection' },
        { name: 'ConnectorDelivery' },
        { name: 'ConnectorOperation' },
        { name: 'ExternalResource' },
        { name: 'ResourceLink' },
      ])
      expect(await db.$queryRaw('SELECT key, value FROM "Setting"')).toEqual([
        { key: 'retained.setting', value: 'retained-value' },
      ])
    } finally {
      await db.$disconnect()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('persists approval, fences competing connections, and retains uncertain writes across reopen', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'connector-storage-'))
    const options = { datasources: { db: { url: `file:${path.join(directory, 'profile.db')}` } } }
    const first = new DbClient(options)
    const second = new DbClient(options)
    try {
      await first.$executeRawUnsafe(`
        CREATE TABLE "IncidentThread" (id TEXT PRIMARY KEY, title TEXT, prompt TEXT, state TEXT, "sessionId" TEXT,
          "createdAt" TEXT, "updatedAt" TEXT, "archivedAt" TEXT, "deletedAt" TEXT, "lastMessagePreview" TEXT);
        CREATE TABLE "IncidentMessage" (id TEXT PRIMARY KEY, "threadId" TEXT, "sortOrder" INTEGER, kind TEXT, text TEXT,
          "streamText" TEXT, "toolCallsJson" TEXT, "finalText" TEXT, status TEXT, "errorMsg" TEXT, "messageJson" TEXT, "createdAt" TEXT, "updatedAt" TEXT);
      `)
      await createDesktopStateHandlers(first)['incidents:saveThread']?.({ thread: { id: 'thread', title: 'Thread', prompt: 'Investigate', state: 'completed', createdAt: new Date().toISOString() } })
      await saveIncidentThreadMessages(first, 'thread', [{ id: 'm-1', kind: 'user', text: 'Preserved message' }])
      await ensureConnectorStorageSchema(first)
      await ensureConnectorStorageSchema(first)
      await first.$queryRaw(`INSERT INTO "ConnectorConnection"
        (id,"connectorId",name,"nameKey",target,"configCiphertext","configVersion",status,"createdAt","updatedAt")
        VALUES ('instance','example','Example','example','https://example.test','encrypted-config',1,'active',?,?) RETURNING id`,
      new Date().toISOString(), new Date().toISOString())
      const hash = 'a'.repeat(64)
      await first.$queryRaw(`INSERT INTO "ConnectorOperation"
        (id,"threadId","connectionId","idempotencyKey","requestHash","requestCiphertext","connectorId","connectorVersion","actionId",target,"connectionName","connectionRevision","proposedBy","createdAt","updatedAt")
        VALUES ('intent','thread','instance','intent',?,'encrypted-request','example','1','create','https://example.test','Example',1,'local-user',?,?) RETURNING id`,
      hash, new Date().toISOString(), new Date().toISOString())
      const store = new DesktopConnectorOperationStore(first, 'local-user')
      const competingStore = new DesktopConnectorOperationStore(second, 'local-user')
      expect(await store.claim('intent')).toBeUndefined()
      expect(await store.approve('intent', 'b'.repeat(64))).toBeUndefined()
      expect(await store.approve('intent', hash)).toBeDefined()
      const claims = await Promise.all([store.claim('intent'), competingStore.claim('intent')])
      const winner = claims.find((claim) => claim !== undefined)
      expect(claims.filter(Boolean)).toHaveLength(1)
      if (winner?.leaseToken === null || winner?.leaseToken === undefined) throw new Error('Missing claim token')
      expect(await competingStore.finish({ id: 'intent', token: 'stale', status: 'succeeded', resultCiphertext: null, resourceId: null })).toEqual(false)
      await first.$queryRaw('UPDATE "ConnectorOperation" SET "leaseExpiresAt" = 0 WHERE id = ? RETURNING id', 'intent')
      expect(await store.expire()).toEqual(['intent'])
      expect(await store.claim('intent')).toBeUndefined()
      expect(await store.finish({ id: 'intent', token: winner.leaseToken, status: 'succeeded', resultCiphertext: null, resourceId: null })).toEqual(false)
      const reopened = new DbClient(options)
      try {
        const rows = await reopened.$queryRaw('SELECT status, "requestCiphertext" FROM "ConnectorOperation" WHERE id = ?', 'intent')
        expect(rows).toEqual([{ status: 'uncertain', requestCiphertext: 'encrypted-request' }])
      } finally {
        await reopened.$disconnect()
      }
      await saveIncidentThreadMessages(first, 'thread', [{ id: 'm-1', kind: 'user', text: 'Preserved message' }])
      await first.$executeRawUnsafe(`CREATE TRIGGER reject_message BEFORE INSERT ON "IncidentMessage"
        BEGIN SELECT RAISE(ABORT, 'simulated snapshot write failure'); END;`)
      await expect(saveIncidentThreadMessages(first, 'thread', [{ id: 'm-2', kind: 'user', text: 'Replacement' }]))
        .rejects.toThrow('simulated snapshot write failure')
      expect(await first.$queryRaw('SELECT id FROM "IncidentMessage"')).toEqual([{ id: 'm-1' }])
      await first.$executeRawUnsafe('DROP TRIGGER reject_message')
      expect((await first.$queryRaw('SELECT "threadId" FROM "ConnectorOperation" WHERE id = ?', 'intent'))[0]?.threadId).toBe('thread')
      await expect(async () => {
        await first.$queryRaw('DELETE FROM "ConnectorConnection" WHERE id = ? RETURNING id', 'instance')
      }).rejects.toThrow()
    } finally {
      await first.$disconnect()
      await second.$disconnect()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
