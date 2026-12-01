import { randomUUID } from 'node:crypto'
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
      $executeRawUnsafe: async () => {},
      $queryRawUnsafe: async () => [],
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
      $executeRawUnsafe: async () => {},
      $queryRawUnsafe: async () => [],
      $transaction: async <T>(operation: () => Promise<T>): Promise<T> => await operation(),
    }
    const store = new SqliteRunbookResultStore(database)

    await expect(store.markStaleRunningSessionsFailed({ heartbeatGraceMs: 0 })).resolves.toBe(1)
    expect(row.status).toBe('failed')
    expect(JSON.parse(String(row.executionSnapshotJson))).toMatchObject({ status: 'failed' })
    expect(row.completedAt).toEqual(expect.any(String))
  })
})
