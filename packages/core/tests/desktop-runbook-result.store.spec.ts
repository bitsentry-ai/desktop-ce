import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import {
  SqliteRunbookResultStore,
  type DesktopRunbookResultDatabase,
} from '../src/features/runbooks/desktop-runbook-result.store'
import type { RunbookExecutionRecord } from '../src/features/runbooks/desktop-runbook.types'
import type { DbRow, WhereInput } from '../src/features/desktop/desktop-database-client'

function snapshot(executionId: string, snapshotVersion: number): RunbookExecutionRecord {
  return {
    executionId,
    runbookId: 'runbook-1',
    runbookRevisionNumber: 1,
    runbookTitle: 'Runbook',
    status: 'running',
    startedAt: '2026-07-30T00:00:00.000Z',
    source: 'manual',
    snapshotVersion,
    steps: [],
  }
}

describe('SqliteRunbookResultStore', () => {
  it('persists concurrent execution snapshots without overlapping SQLite transactions', async () => {
    const snapshots = new Map<string, RunbookExecutionRecord>([
      ['result-a', snapshot('execution-a', 0)],
      ['result-b', snapshot('execution-b', 0)],
    ])
    const rows = new Map<string, DbRow>(
      [...snapshots.entries()].map(([id, execution]) => [
        id,
        {
          id,
          status: execution.status,
          startedAt: execution.startedAt,
          completedAt: null,
          updatedAt: execution.startedAt,
          executionSnapshotJson: JSON.stringify(execution),
        },
      ]),
    )
    let transactionActive = false
    const database: DesktopRunbookResultDatabase = {
      investigationSession: {
        create: async () => ({}),
        update: async ({ where, data }) => {
          const row = rows.get(where.id)
          if (row !== undefined) {
            Object.assign(row, data)
          }
          return {}
        },
        updateMany: async ({ where, data }) => {
          const id = String(where?.id)
          const row = rows.get(id)
          if (row === undefined) return { count: 0 }

          const directStatus = where?.status
          let allowedStatuses: Array<unknown> = []
          if (Array.isArray(where?.OR)) {
            allowedStatuses = where.OR
              .filter((condition): condition is WhereInput =>
                typeof condition === 'object' && condition !== null && !Array.isArray(condition),
              )
              .map((condition) => condition.status)
          }
          let statusMatches: boolean
          if (directStatus === undefined) {
            statusMatches = allowedStatuses.length === 0 || allowedStatuses.includes(row.status)
          } else {
            statusMatches = row.status === directStatus
          }
          if (!statusMatches) return { count: 0 }

          Object.assign(row, data)
          const execution = JSON.parse(String(row.executionSnapshotJson)) as RunbookExecutionRecord
          snapshots.set(id, execution)
          return { count: 1 }
        },
        findUnique: async ({ where }) => {
          return rows.get(String(where.id)) ?? null
        },
        findFirst: async () => null,
        findMany: async () => [],
      },
      $executeRaw: async () => 1,
      $queryRaw: async () => [],
      $transaction: async <T>(operation: () => Promise<T>): Promise<T> => {
        if (transactionActive) {
          throw new Error('cannot start a transaction within a transaction')
        }
        transactionActive = true
        try {
          return await operation()
        } finally {
          transactionActive = false
        }
      },
    }
    const store = new SqliteRunbookResultStore(database)

    await expect(Promise.all([
      store.applyExecutionSnapshotEvent('result-a', {
        eventId: 'event-a',
        expectedSnapshotVersion: 0,
        snapshot: snapshot('execution-a', 1),
      }),
      store.applyExecutionSnapshotEvent('result-b', {
        eventId: 'event-b',
        expectedSnapshotVersion: 0,
        snapshot: snapshot('execution-b', 1),
      }),
    ])).resolves.toEqual(['accepted', 'accepted'])

    expect(snapshots.get('result-a')?.snapshotVersion).toBe(1)
    expect(snapshots.get('result-b')?.snapshotVersion).toBe(1)
  })

  it('reconciles a running result whose execution control row is gone', async () => {
    const executionId = randomUUID()
    const resultId = randomUUID()
    const running = snapshot(executionId, 3)
    const row = {
      id: resultId,
      executionId,
      status: 'running',
      startedAt: running.startedAt,
      completedAt: null,
      updatedAt: running.startedAt,
      executionSnapshotJson: JSON.stringify(running),
    }
    const database: DesktopRunbookResultDatabase = {
      investigationSession: {
        create: async () => ({}),
        update: async ({ data }) => { Object.assign(row, data); return row },
        updateMany: async ({ where, data }) => {
          if (where?.id !== row.id || where?.status !== row.status) return { count: 0 }
          Object.assign(row, data)
          return { count: 1 }
        },
        findUnique: async () => row,
        findFirst: async () => null,
        findMany: async () => [row],
      },
      $executeRaw: async () => 1,
      $queryRaw: async () => [],
      $transaction: async <T>(operation: () => Promise<T>): Promise<T> => await operation(),
    }
    const store = new SqliteRunbookResultStore(database)

    await expect(store.markStaleRunningSessionsFailed({ heartbeatGraceMs: 0 })).resolves.toBe(1)
    expect(row.status).toBe('failed')
    expect(JSON.parse(String(row.executionSnapshotJson))).toMatchObject({ status: 'failed' })
    expect(row.completedAt).toEqual(expect.any(String))
  })

  it('keeps the event journal of other runs when a run with a hostile id completes', async () => {
    const sqlite = new Database(':memory:')
    sqlite.exec(`
      CREATE TABLE "RunbookExecutionEventJournal" (
        "executionId" TEXT, "eventId" TEXT, "resultId" TEXT, "expectedSnapshotVersion" INTEGER,
        "acceptedSnapshotVersion" INTEGER, "acceptedAt" TEXT
      );
      INSERT INTO "RunbookExecutionEventJournal" ("executionId", "eventId") VALUES ('other-run', 'other-event');
    `)
    const executionId = "x' OR 1=1; DROP TABLE \"RunbookExecutionEventJournal\"; --"
    const row: DbRow = {
      id: 'result-1',
      executionId,
      status: 'running',
      startedAt: '2026-07-30T00:00:00.000Z',
      executionSnapshotJson: JSON.stringify(snapshot(executionId, 0)),
    }
    const text = (query: TemplateStringsArray | string) =>
      typeof query === 'string' ? query : query.join('?')
    const store = new SqliteRunbookResultStore({
      investigationSession: {
        create: async () => ({}),
        update: async ({ data }) => Object.assign(row, data),
        updateMany: async ({ data }) => { Object.assign(row, data); return { count: 1 } },
        findUnique: async () => row,
        findFirst: async () => null,
        findMany: async () => [],
      },
      $executeRaw: async (query, ...params) => sqlite.prepare(text(query)).run(...params).changes,
      $queryRaw: async <T>(query: TemplateStringsArray | string, ...params: unknown[]) =>
        sqlite.prepare<unknown[], T>(text(query)).all(...params),
      $transaction: async <T>(operation: () => Promise<T>): Promise<T> => await operation(),
    })

    await store.applyExecutionSnapshotEvent('result-1', {
      eventId: 'started',
      expectedSnapshotVersion: 0,
      snapshot: { ...snapshot(executionId, 1), steps: [{ actionId: 's1', order: 0, type: 'shell', title: 'Run', status: 'running' }] },
    })
    await store.applyExecutionSnapshotEvent('result-1', {
      eventId: 'completed',
      expectedSnapshotVersion: 1,
      snapshot: { ...snapshot(executionId, 2), status: 'completed', completedAt: '2026-07-30T00:01:00.000Z' },
    })

    expect(
      sqlite.prepare('SELECT "executionId", "eventId" FROM "RunbookExecutionEventJournal"').all(),
    ).toEqual([
      { executionId: 'other-run', eventId: 'other-event' },
      { executionId, eventId: 'completed' },
    ])
    sqlite.close()
  })
})
