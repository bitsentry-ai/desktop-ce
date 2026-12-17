import path from 'node:path'
import { z } from 'zod'
import type { AgentUsageRecord } from '@bitsentry-ce/core/features/agent-usage'
import type {
  ReadOnlySqliteQuery,
  ReadOnlySqliteResult,
} from '@bitsentry-ce/core/features/desktop/query-read-only-sqlite'
import { objectField, parseJsonObject, tokenCount } from './transcript-usage-reader.js'

/** Runs one read-only query. Production passes `queryReadOnlySqlite`; tests pass a fake. */
export type OpenCodeSqliteQuery = <T>(query: ReadOnlySqliteQuery<T>) => Promise<ReadOnlySqliteResult<T>>

const OPENCODE_DATABASE_NAME = /^opencode(?:-[A-Za-z0-9_-]+)?\.db$/
const OPENCODE_GATEWAYS = new Set(['opencode', 'opencode-go'])
const LITELLM_PROVIDER_PREFIXES = new Map([['opencode-go', 'opencode_go']])
const MESSAGE_TABLES = ['session_message', 'message'] as const

const columnRowSchema = z.object({ table_name: z.string(), column_name: z.string() })
const nullableString = z.string().nullable()
const nullableNumber = z.number().nullable()
const messageRowSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  created: nullableNumber,
  data_created: nullableNumber,
  tokens: nullableString,
  cost: nullableNumber,
  model_id: nullableString,
  provider_id: nullableString,
  model_model_id: nullableString,
  legacy_model_id: nullableString,
  legacy_provider_id: nullableString,
  seq: nullableNumber,
})
const forkRowSchema = z.object({
  id: z.string(),
  parent: z.string(),
  created: z.number(),
  last_copied_seq: z.number(),
})
type OpenCodeMessageRow = z.infer<typeof messageRowSchema>

/** OpenCode keeps its history in `opencode*.db` under `$XDG_DATA_HOME/opencode` (default `~/.local/share/opencode`). */
export function openCodeDataDirectory(env: NodeJS.ProcessEnv, homeDir: string): string {
  const dataHome = env.XDG_DATA_HOME?.trim()
  if (dataHome !== undefined && dataHome !== '') return path.join(dataHome, 'opencode')
  return path.join(homeDir, '.local', 'share', 'opencode')
}

export function isOpenCodeDatabaseName(fileName: string): boolean {
  return OPENCODE_DATABASE_NAME.test(fileName)
}

function messageQuery(table: (typeof MESSAGE_TABLES)[number], columns: Set<string>): string {
  const hasCreated = columns.has('time_created')
  const created = hasCreated ? 'time_created' : 'NULL'
  const seq = table === 'session_message' && columns.has('seq') ? 'seq' : 'NULL'
  const typedRows = table === 'session_message' && columns.has('type')
  let filter = "json_extract(data, '$.role') = 'assistant'"
  if (typedRows) filter = "type IN ('assistant', 'compaction')"
  if (hasCreated) filter += ' AND time_created >= ?'
  return `SELECT id, session_id, ${created} AS created, ${seq} AS seq,
      json_extract(data, '$.time.created') AS data_created,
      json_extract(data, '$.tokens') AS tokens,
      json_extract(data, '$.cost') AS cost,
      json_extract(data, '$.model.id') AS model_id,
      json_extract(data, '$.model.providerID') AS provider_id,
      json_extract(data, '$.model.modelID') AS model_model_id,
      json_extract(data, '$.modelID') AS legacy_model_id,
      json_extract(data, '$.providerID') AS legacy_provider_id
    FROM ${table}
    WHERE json_valid(data) AND ${filter}`
}

function reportedCost(cost: number | null, providerId: string, modelId: string): number | null {
  if (cost === null || !Number.isFinite(cost) || cost < 0) return null
  if (cost > 0) return cost
  if (OPENCODE_GATEWAYS.has(providerId) && modelId.endsWith('-free')) return 0
  return null
}

const FORKS_QUERY = `SELECT fork.id, fork.fork_session_id AS parent, fork.time_created AS created,
    (SELECT MAX(copied.seq) FROM session_message AS copied
     WHERE copied.session_id = fork.fork_session_id
       AND CASE json_extract(fork.fork_boundary, '$.type')
         WHEN 'through' THEN copied.seq <= boundary.seq
         WHEN 'before' THEN copied.seq < boundary.seq
       END) AS last_copied_seq
  FROM session_v2 AS fork
  JOIN session_message AS boundary
    ON boundary.session_id = fork.fork_session_id
   AND boundary.id = json_extract(fork.fork_boundary, '$.messageID')
  WHERE fork.fork_session_id IS NOT NULL AND json_valid(fork.fork_boundary)`

/**
 * Maps one OpenCode assistant message. OpenCode counts reasoning apart from
 * output, so both are billed as output. A recorded cost of zero means "free"
 * only for OpenCode's own free gateway models; elsewhere it means unknown.
 */
export function openCodeRecordFromRow(row: OpenCodeMessageRow): AgentUsageRecord | null | undefined {
  if (row.tokens === null) return undefined
  const tokens = parseJsonObject(row.tokens)
  const cache = objectField(tokens?.cache)
  const modelId = row.model_id ?? row.model_model_id ?? row.legacy_model_id
  const providerId = row.provider_id ?? row.legacy_provider_id ?? ''
  const timestampMs = row.data_created ?? row.created
  const input = tokenCount(tokens?.input ?? 0)
  const output = tokenCount(tokens?.output ?? 0)
  const reasoning = tokenCount(tokens?.reasoning ?? 0)
  const cacheRead = tokenCount(cache?.read ?? 0)
  const cacheWrite = tokenCount(cache?.write ?? 0)
  if (
    tokens === undefined ||
    modelId === null ||
    timestampMs === null ||
    input === undefined ||
    output === undefined ||
    reasoning === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return null
  }
  if (input + output + reasoning + cacheRead + cacheWrite === 0) return undefined

  const namesProvider = providerId === '' || modelId.includes('/')
  const model = namesProvider ? modelId : `${providerId}/${modelId}`
  const prefix = namesProvider ? undefined : LITELLM_PROVIDER_PREFIXES.get(providerId)
  return {
    provider: 'opencode',
    timestampMs,
    model,
    sessionId: row.session_id,
    dedupeKey: `opencode:${row.id}`,
    reportedCostUsd: reportedCost(row.cost, providerId, modelId),
    priceKeys: prefix === undefined ? [] : [`${prefix}/${modelId}`],
    uncachedInput: input,
    cachedInput: cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    output: output + reasoning,
  }
}

export interface OpenCodeDatabaseScan {
  records: AgentUsageRecord[]
  skippedRecords: number
}

interface OpenCodeFork {
  parent: string
  created: number
  lastCopiedSeq: number
}

async function readForks(
  dbPath: string,
  query: OpenCodeSqliteQuery,
  tableColumns: Map<string, Set<string>>,
): Promise<Map<string, OpenCodeFork>> {
  const forks = new Map<string, OpenCodeFork>()
  const sessions = tableColumns.get('session_v2')
  const canFork =
    tableColumns.get('session_message')?.has('seq') === true &&
    sessions?.has('fork_session_id') === true &&
    sessions.has('fork_boundary') &&
    sessions.has('time_created')
  if (!canFork) return forks
  const result = await query({ dbPath, sql: FORKS_QUERY, row: forkRowSchema, timeoutMs: 60_000 })
  for (const row of result.rows) {
    forks.set(row.id, { parent: row.parent, created: row.created, lastCopiedSeq: row.last_copied_seq })
  }
  return forks
}

function originalOf(forks: Map<string, OpenCodeFork>, sessionId: string, seq: number, created: number): string {
  const visited = new Set<string>()
  let session = sessionId
  let fork = forks.get(session)
  while (fork !== undefined && seq <= fork.lastCopiedSeq && created < fork.created && !visited.has(session)) {
    visited.add(session)
    session = fork.parent
    fork = forks.get(session)
  }
  return `${session}:${seq}`
}

async function readTableColumns(dbPath: string, query: OpenCodeSqliteQuery): Promise<Map<string, Set<string>>> {
  const columns = await query({
    dbPath,
    sql: `SELECT m.name AS table_name, p.name AS column_name
      FROM sqlite_master AS m JOIN pragma_table_info(m.name) AS p
      WHERE m.type = 'table' AND m.name IN ('session_message', 'message', 'session_v2')`,
    row: columnRowSchema,
  })
  const tableColumns = new Map<string, Set<string>>()
  for (const row of columns.rows) {
    const set = tableColumns.get(row.table_name) ?? new Set<string>()
    set.add(row.column_name)
    tableColumns.set(row.table_name, set)
  }
  return tableColumns
}

interface MessageKeys {
  forks: Map<string, OpenCodeFork>
  idsBySeq: Map<string, string>
}

function copyDedupeKey(keys: MessageKeys, row: OpenCodeMessageRow, timestampMs: number): string | undefined {
  if (row.seq === null || keys.forks.size === 0) return undefined
  const original = originalOf(keys.forks, row.session_id, row.seq, timestampMs)
  const originalId = keys.idsBySeq.get(original)
  return originalId === undefined ? `opencode:copy:${original}` : `opencode:${originalId}`
}

function addMessageRows(scan: OpenCodeDatabaseScan, rows: readonly OpenCodeMessageRow[], keys: MessageKeys): void {
  for (const row of rows) {
    if (row.seq !== null) keys.idsBySeq.set(`${row.session_id}:${row.seq}`, row.id)
  }
  for (const row of rows) {
    const record = openCodeRecordFromRow(row)
    if (record === null) scan.skippedRecords += 1
    if (record === null || record === undefined) continue
    record.dedupeKey = copyDedupeKey(keys, row, record.timestampMs) ?? record.dedupeKey
    scan.records.push(record)
  }
}

/**
 * Reads the assistant messages created since `sinceMs` from one OpenCode
 * database, read-only. A message is keyed by its id, which a copy in the
 * legacy `message` table keeps. A fork copies its parent's messages under new
 * ids but keeps their `seq`, so a copy is keyed by the message it copied.
 */
export async function readOpenCodeDatabase(
  dbPath: string,
  query: OpenCodeSqliteQuery,
  sinceMs: number,
): Promise<OpenCodeDatabaseScan> {
  const tableColumns = await readTableColumns(dbPath, query)
  const keys: MessageKeys = { forks: await readForks(dbPath, query, tableColumns), idsBySeq: new Map() }
  const scan: OpenCodeDatabaseScan = { records: [], skippedRecords: 0 }
  for (const table of MESSAGE_TABLES) {
    const tableSet = tableColumns.get(table)
    if (tableSet === undefined || !tableSet.has('data') || !tableSet.has('session_id')) continue
    const parameters = tableSet.has('time_created') ? [sinceMs] : []
    const result = await query({ dbPath, sql: messageQuery(table, tableSet), parameters, row: messageRowSchema, timeoutMs: 60_000 })
    scan.skippedRecords += result.invalidRows
    addMessageRows(scan, result.rows, keys)
  }
  return scan
}
