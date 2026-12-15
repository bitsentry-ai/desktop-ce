import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'
import type { z } from 'zod'

type SqliteParameter = string | number | bigint | null

const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
let db = null
try {
  const Database = require(workerData.driverPath)
  db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true })
  db.pragma('query_only = ON')
  db.pragma('busy_timeout = ' + String(workerData.busyTimeoutMs))
  parentPort.postMessage({ rows: db.prepare(workerData.sql).all(...workerData.parameters) })
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) })
} finally {
  if (db !== null) db.close()
}
`

const BUSY_TIMEOUT_MS = 200
const DEFAULT_TIMEOUT_MS = 30_000

export interface ReadOnlySqliteQuery<T> {
  dbPath: string
  sql: string
  parameters?: SqliteParameter[]
  row: z.ZodType<T>
  timeoutMs?: number
  /** Module loaded as the SQLite driver. Defaults to `better-sqlite3`. */
  driverPath?: string
}

export interface ReadOnlySqliteResult<T> {
  rows: T[]
  invalidRows: number
}

function replyRows(reply: unknown): { rows: unknown[] } | { error: string } {
  if (typeof reply === 'object' && reply !== null) {
    if ('rows' in reply && Array.isArray(reply.rows)) return { rows: reply.rows }
    if ('error' in reply && typeof reply.error === 'string') return { error: reply.error }
  }
  return { error: 'The SQLite reader sent an unexpected reply.' }
}

/**
 * Runs one query against another program's SQLite database on a worker thread,
 * opened read-only with `query_only`, so a large read never blocks the main
 * thread and the file is never written. Rows that do not match `row` are
 * counted and dropped.
 */
export function queryReadOnlySqlite<T>(query: ReadOnlySqliteQuery<T>): Promise<ReadOnlySqliteResult<T>> {
  const driverPath = query.driverPath ?? createRequire(__filename).resolve('better-sqlite3')
  const timeoutMs = query.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      driverPath,
      dbPath: query.dbPath,
      sql: query.sql,
      parameters: query.parameters ?? [],
      busyTimeoutMs: BUSY_TIMEOUT_MS,
    },
  })
  return new Promise((resolve, reject) => {
    let settled = false
    const settle = (finish: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      finish()
    }
    const timer = setTimeout(() => {
      settle(() => {
        reject(new Error(`Reading ${query.dbPath} took longer than ${String(timeoutMs)} ms. Nothing was changed.`))
      })
    }, timeoutMs)
    worker.once('error', (error) => {
      settle(() => {
        reject(error)
      })
    })
    worker.once('exit', (code) => {
      settle(() => {
        reject(new Error(`The SQLite reader for ${query.dbPath} stopped before it answered (exit code ${String(code)}). Nothing was changed.`))
      })
    })
    worker.once('message', (message: unknown) => {
      settle(() => {
        const reply = replyRows(message)
        if ('error' in reply) {
          reject(new Error(`Could not read ${query.dbPath}: ${reply.error}`))
          return
        }
        const rows: T[] = []
        let invalidRows = 0
        for (const candidate of reply.rows) {
          const parsed = query.row.safeParse(candidate)
          if (parsed.success) rows.push(parsed.data)
          else invalidRows += 1
        }
        resolve({ rows, invalidRows })
      })
    })
  })
}
