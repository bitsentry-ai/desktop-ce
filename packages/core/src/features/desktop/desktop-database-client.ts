import { retireDesktopTables } from './desktop-retirement'
import { SqliteWorker } from './desktop-database-worker'
import BetterSqlite3 from 'better-sqlite3'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'crypto'
import type { RunbookSecretVault } from '../runbooks/runbook-secrets'

type SqliteParameter = string | number | bigint | Buffer | null
type RawSqlStatement = string | TemplateStringsArray

interface TableSpec {
  readonly quotedName: string
  readonly columns: readonly string[]
  readonly columnSet: ReadonlySet<string>
  readonly dates: ReadonlySet<string>
  readonly booleans: ReadonlySet<string>
  readonly selectAllSql: string
  readonly insertSql: string
}

interface TableSpecOptions {
  dates?: readonly string[]
  booleans?: readonly string[]
}

function quoteId(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function sqliteTable(
  name: string,
  columns: readonly string[],
  options: TableSpecOptions = {},
): TableSpec {
  const quotedName = quoteId(name)
  const quotedColumns = columns.map(quoteId).join(', ')
  const placeholders = columns.map(() => '?').join(', ')
  return {
    quotedName,
    columns,
    columnSet: new Set(columns),
    dates: new Set(options.dates ?? []),
    booleans: new Set(options.booleans ?? []),
    selectAllSql: quotedColumns,
    insertSql: `INSERT INTO ${quotedName} (${quotedColumns}) VALUES (${placeholders}) RETURNING ${quotedColumns}`,
  }
}

const settingTable = sqliteTable(
  'Setting',
  ['id', 'key', 'value', 'type', 'description', 'userId', 'createdAt', 'updatedAt'],
  { dates: ['createdAt', 'updatedAt'] },
)

const auditLogTable = sqliteTable(
  'AuditLog',
  ['id', 'action', 'userId', 'details', 'createdAt'],
  { dates: ['createdAt'] },
)

const errorSourceTable = sqliteTable(
  'ErrorSource',
  [
    'id', 'sourceType', 'name', 'accessTokenRef', 'refreshTokenRef', 'expiresAt',
    'grantedScopes', 'configuration', 'logLevelThreshold', 'additionalMetadata',
    'syncEnabled', 'autoDiagnosisEnabled', 'lastSyncAt', 'lastSyncStatus',
    'lastSyncError', 'createdAt', 'updatedAt',
  ],
  {
    dates: ['expiresAt', 'lastSyncAt', 'createdAt', 'updatedAt'],
    booleans: ['syncEnabled', 'autoDiagnosisEnabled'],
  },
)

const errorIssueTable = sqliteTable(
  'ErrorIssue',
  [
    'id', 'sourceId', 'externalIssueId', 'externalShortId', 'title', 'culprit',
    'type', 'metadata', 'projectIdentifier', 'level', 'status', 'isUnhandled',
    'firstSeen', 'lastSeen', 'eventCount', 'userCount', 'tags', 'environment',
    'release', 'platform', 'additionalMetadata', 'diagnosisStatus',
    'diagnosisResult', 'createdAt', 'updatedAt',
  ],
  {
    dates: ['firstSeen', 'lastSeen', 'createdAt', 'updatedAt'],
    booleans: ['isUnhandled'],
  },
)

const errorEventTable = sqliteTable(
  'ErrorEvent',
  [
    'id', 'sourceId', 'issueId', 'externalEventId', 'timestamp', 'message',
    'exceptionType', 'exceptionValue', 'exceptionMechanism', 'stacktrace',
    'inAppFrames', 'tags', 'contexts', 'userContext', 'requestContext',
    'environment', 'release', 'serverName', 'traceId', 'requestId',
    'transactionName', 'additionalMetadata', 'createdAt', 'updatedAt',
  ],
  { dates: ['timestamp', 'createdAt', 'updatedAt'] },
)

const incidentThreadTable = sqliteTable(
  'IncidentThread',
  [
    'id', 'title', 'prompt', 'state', 'sessionId',
    'createdAt', 'updatedAt', 'archivedAt', 'deletedAt', 'lastMessagePreview',
  ],
  { dates: ['createdAt', 'updatedAt', 'archivedAt', 'deletedAt'] },
)

const runbookAuthoringProposalTable = sqliteTable(
  'RunbookAuthoringProposal',
  ['id', 'incidentThreadId', 'artifactId', 'artifactVersion', 'proposalJson', 'createdAt', 'updatedAt'],
  { dates: ['createdAt', 'updatedAt'] },
)

const agentQueuedMessageTable = sqliteTable(
  'AgentQueuedMessage',
  ['id', 'incidentThreadId', 'position', 'inputJson', 'queuedAt', 'held'],
  { booleans: ['held'] },
)

const globalVariableTable = sqliteTable(
  'GlobalVariable',
  ['id', 'key', 'value', 'valueRef', 'description', 'secure', 'createdAt', 'updatedAt'],
  { dates: ['createdAt', 'updatedAt'], booleans: ['secure'] },
)

const runbookTable = sqliteTable(
  'Runbook',
  ['id', 'title', 'description', 'idleTimeout', 'revisionNumber', 'createdAt', 'updatedAt', 'deletedAt'],
  { dates: ['createdAt', 'updatedAt', 'deletedAt'] },
)

const runbookActionTable = sqliteTable(
  'RunbookAction',
  [
    'id', 'runbookId', 'sortOrder', 'type', 'title', 'command', 'prompt',
    'llmProviderKey', 'llmModel', 'url', 'method', 'headersJson', 'body',
    'query', 'sourceId', 'parametersJson', 'logFilterJson', 'createdAt', 'updatedAt',
  ],
  { dates: ['createdAt', 'updatedAt'] },
)

const investigationSessionTable = sqliteTable(
  'InvestigationSession',
  [
    'id', 'runbookId', 'runbookVersionId', 'runbookTitle', 'runbookRequestKey',
    'runbookRevisionNumber', 'runbookContextJson', 'executionId', 'incidentThreadId',
    'executionSnapshotJson', 'status', 'startedAt', 'completedAt', 'prompt',
    'createdAt', 'updatedAt',
  ],
  { dates: ['startedAt', 'completedAt', 'createdAt', 'updatedAt'] },
)

const investigationTraceEntryTable = sqliteTable(
  'InvestigationTraceEntry',
  ['id', 'investigationSessionId', 'content', 'createdAt', 'updatedAt'],
  { dates: ['createdAt', 'updatedAt'] },
)

const investigationToolRunTable = sqliteTable(
  'InvestigationToolRun',
  [
    'id', 'investigationSessionId', 'sortOrder', 'toolCallId', 'toolName',
    'state', 'output', 'error', 'createdAt', 'updatedAt',
  ],
  { dates: ['createdAt', 'updatedAt'] },
)

const investigationReportTable = sqliteTable(
  'InvestigationReport',
  ['id', 'investigationSessionId', 'content', 'createdAt', 'updatedAt'],
  { dates: ['createdAt', 'updatedAt'] },
)

const legacyImportLedgerTable = sqliteTable(
  'LegacyImportLedger',
  ['key', 'importedAt', 'payloadJson'],
  { dates: ['importedAt'] },
)

const mcpServerTable = sqliteTable(
  'McpServer',
  [
    'id', 'name', 'transportType', 'enabled', 'eager', 'configJson',
    'toolPolicyJson', 'trustReadOnlyHints', 'timeoutMs', 'revision',
    'lastStatus', 'lastError', 'lastToolCount', 'lastSyncedAt',
    'createdAt', 'updatedAt',
  ],
  {
    dates: ['lastSyncedAt', 'createdAt', 'updatedAt'],
    booleans: ['enabled', 'eager', 'trustReadOnlyHints'],
  },
)

const modelTables = {
  setting: settingTable,
  auditLog: auditLogTable,
  errorSource: errorSourceTable,
  errorIssue: errorIssueTable,
  errorEvent: errorEventTable,
  incidentThread: incidentThreadTable,
  runbookAuthoringProposal: runbookAuthoringProposalTable,
  agentQueuedMessage: agentQueuedMessageTable,
  globalVariable: globalVariableTable,
  runbook: runbookTable,
  runbookAction: runbookActionTable,
  investigationSession: investigationSessionTable,
  investigationTraceEntry: investigationTraceEntryTable,
  investigationToolRun: investigationToolRunTable,
  investigationReport: investigationReportTable,
  legacyImportLedger: legacyImportLedgerTable,
  mcpServer: mcpServerTable,
} as const

type ModelName = keyof typeof modelTables

/** A value a hydrated row stores: sqlite primitives, with date and boolean columns hydrated back to their types. */
export type SqliteCellValue = string | number | boolean | bigint | null | Date
export type DbRow = { [key: string]: SqliteCellValue | undefined }

/** One column condition: a plain value or the operator object form. */
export type ColumnFilter = SqliteCellValue | DbColumnFilter

export type DbColumnFilter = {
  equals?: SqliteCellValue | null
  contains?: SqliteCellValue
  startsWith?: SqliteCellValue
  in?: readonly SqliteCellValue[] | SqliteCellValue
  gte?: SqliteCellValue
  lte?: SqliteCellValue
  gt?: SqliteCellValue
  lt?: SqliteCellValue
  not?: ColumnFilter | null
}

export type WhereInput = {
  [key: string]:
    | ColumnFilter
    | null
    | readonly WhereInput[]
    | undefined
}
type SelectInput = { [key: string]: boolean | undefined }
type OrderByInput = { [key: string]: 'asc' | 'desc' | undefined }

export interface FindManyArgs {
  where?: WhereInput
  select?: SelectInput
  orderBy?: OrderByInput
  skip?: number
  take?: number
}

export interface FindUniqueArgs extends FindManyArgs {
  where: WhereInput
}

export interface CreateArgs {
  data: DbRow
}

export interface UpdateArgs {
  where: WhereInput
  data: DbRow
}

export interface UpdateManyArgs {
  where?: WhereInput
  data: DbRow
}

export interface DeleteArgs {
  where: WhereInput
}

export interface DeleteManyArgs {
  where?: WhereInput
}

export interface CountArgs {
  where?: WhereInput
}

export interface UpsertArgs {
  where: WhereInput
  create: DbRow
  update: DbRow
}

export interface DbClientOptions {
  datasources?: {
    db?: {
      url?: string
    }
  }
}

type BatchCount = { count: number }

interface ModelDelegate {
  findUnique(args: FindUniqueArgs): Promise<DbRow | null>
  findFirst(args?: FindManyArgs): Promise<DbRow | null>
  findMany(args?: FindManyArgs): Promise<DbRow[]>
  count(args?: CountArgs): Promise<number>
  create(args: CreateArgs): Promise<DbRow>
  update(args: UpdateArgs): Promise<DbRow>
  updateMany(args: UpdateManyArgs): Promise<BatchCount>
  delete(args: DeleteArgs): Promise<DbRow>
  deleteMany(args?: DeleteManyArgs): Promise<BatchCount>
  upsert(args: UpsertArgs): Promise<DbRow>
}

interface SqlClause {
  sql: string
  params: SqliteParameter[]
  cacheable: boolean
}

const STATEMENT_CACHE_SIZE = 200
const MAX_CACHEABLE_IN_LIST = 4
const COMPARISON_OPS: readonly (readonly [keyof Pick<DbColumnFilter, 'gte' | 'lte' | 'gt' | 'lt'>, string])[] = [
  ['gte', '>='],
  ['lte', '<='],
  ['gt', '>'],
  ['lt', '<'],
]

const DATABASE_UNAVAILABLE_TEXT = {
  database_busy: 'The local database did not answer in time because another BitSentry window or command is using it. Wait a moment, then try again.',
  database_full: 'The local database could not be saved because the disk is full. Free some disk space, then try again.',
}

/** SQLite's own text for these ("database is locked") tells a person nothing they can act on. */
export class DatabaseUnavailableError extends Error {
  constructor(readonly code: keyof typeof DATABASE_UNAVAILABLE_TEXT, cause: unknown) {
    super(DATABASE_UNAVAILABLE_TEXT[code], { cause })
    this.name = 'DatabaseUnavailableError'
  }
}

function toDatabaseError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error))
  if (!(error instanceof BetterSqlite3.SqliteError)) return error
  if (/^SQLITE_(BUSY|LOCKED)/.test(error.code)) return new DatabaseUnavailableError('database_busy', error)
  if (error.code === 'SQLITE_FULL') return new DatabaseUnavailableError('database_full', error)
  return error
}

// Throws synchronously, so a failed statement still rolls back the synchronous transaction it runs in.
function runSql<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    throw toDatabaseError(error)
  }
}

function settle<T>(run: () => T): Promise<T> {
  try {
    return Promise.resolve(run())
  } catch (error) {
    return Promise.reject(toDatabaseError(error))
  }
}

function resolveDatabasePath(url: string): string {
  if (!url.startsWith('file:')) return url
  return decodeURIComponent(url.slice('file:'.length))
}

function toSqlLikeText(value: unknown): string {
  if (value == null) return ''
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  return JSON.stringify(value)
}

function toSqliteParam(value: unknown): SqliteParameter {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || Buffer.isBuffer(value)) {
    return value
  }
  throw new TypeError(`Unsupported SQLite parameter type: ${typeof value}`)
}

function isPlainObject(value: WhereInput[string] | ColumnFilter | WhereInput): value is DbRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

function isDbColumnFilter(value: WhereInput[string]): value is DbColumnFilter {
  return isPlainObject(value)
}

function setDefault(output: DbRow, key: string, value: SqliteCellValue): void {
  if (output[key] === undefined) output[key] = value
}

function applyCreateDefaults(model: ModelName, spec: TableSpec, output: DbRow): void {
  if (model === 'setting') setDefault(output, 'type', 'string')
  else if (model === 'errorSource') {
    setDefault(output, 'id', randomUUID())
    setDefault(output, 'syncEnabled', true)
    setDefault(output, 'autoDiagnosisEnabled', false)
    setDefault(output, 'grantedScopes', '[]')
    setDefault(output, 'configuration', '{}')
  } else if (model === 'errorIssue') {
    setDefault(output, 'id', randomUUID())
    setDefault(output, 'eventCount', 1)
  } else if (model === 'errorEvent') {
    setDefault(output, 'id', randomUUID())
  } else if (model === 'mcpServer') {
    setDefault(output, 'id', randomUUID())
    setDefault(output, 'enabled', true)
    setDefault(output, 'eager', false)
    setDefault(output, 'trustReadOnlyHints', false)
    setDefault(output, 'timeoutMs', 60_000)
    setDefault(output, 'revision', 1)
    setDefault(output, 'lastToolCount', 0)
  }
  const now = new Date().toISOString()
  if (spec.dates.has('createdAt')) setDefault(output, 'createdAt', now)
  if (spec.dates.has('updatedAt')) setDefault(output, 'updatedAt', now)
}

function hydrateValue(spec: TableSpec, field: string, value: SqliteCellValue | undefined): SqliteCellValue | undefined {
  if (value == null) return value
  if (spec.dates.has(field)) {
    if (value instanceof Date) return value
    const parsed = new Date(toSqlLikeText(value))
    return Number.isNaN(parsed.getTime()) ? value : parsed
  }
  if (spec.booleans.has(field)) {
    if (typeof value === 'boolean') return value
    if (typeof value === 'number') return value !== 0
    if (typeof value === 'string') return value !== '0' && value.toLowerCase() !== 'false'
  }
  return value
}

function hydrateRow(spec: TableSpec, row: DbRow) {
  const hydrated: DbRow = {}
  for (const [field, value] of Object.entries(row)) {
    hydrated[field] = hydrateValue(spec, field, value)
  }
  return hydrated
}

function combineClauses(clauses: SqlClause[], joiner: ' AND ' | ' OR '): SqlClause | undefined {
  if (clauses.length === 0) return undefined
  if (clauses.length === 1) return clauses[0]
  return {
    sql: `(${clauses.map((clause) => clause.sql).join(joiner)})`,
    params: clauses.flatMap((clause) => clause.params),
    cacheable: clauses.every((clause) => clause.cacheable),
  }
}

function buildInClause(quotedCol: string, value: DbColumnFilter['in']): SqlClause | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.map(toSqliteParam)
  if (items.length === 0) return { sql: '1 = 0', params: [], cacheable: true }
  return {
    sql: `${quotedCol} IN (${items.map(() => '?').join(', ')})`,
    params: items,
    cacheable: items.length <= MAX_CACHEABLE_IN_LIST,
  }
}

function buildNotClause(spec: TableSpec, field: string, quotedCol: string, value: DbColumnFilter['not']): SqlClause {
  if (value == null) return { sql: `${quotedCol} IS NOT NULL`, params: [], cacheable: true }
  if (isPlainObject(value)) {
    const nested = buildColumnClause(spec, field, value)
    return { sql: `NOT (${nested.sql})`, params: nested.params, cacheable: nested.cacheable }
  }
  return { sql: `${quotedCol} <> ?`, params: [toSqliteParam(value)], cacheable: true }
}

function buildFilterOps(
  spec: TableSpec,
  field: string,
  quotedCol: string,
  filter: DbColumnFilter,
): SqlClause[] {
  const ops: SqlClause[] = []
  if (Object.hasOwn(filter, 'equals')) {
    const val = filter.equals
    ops.push(val == null ? { sql: `${quotedCol} IS NULL`, params: [], cacheable: true } : { sql: `${quotedCol} = ?`, params: [toSqliteParam(val)], cacheable: true })
  }
  if (Object.hasOwn(filter, 'contains')) {
    ops.push({ sql: `${quotedCol} LIKE ?`, params: [`%${toSqlLikeText(filter.contains)}%`], cacheable: true })
  }
  if (Object.hasOwn(filter, 'startsWith')) {
    ops.push({ sql: `${quotedCol} LIKE ?`, params: [`${toSqlLikeText(filter.startsWith)}%`], cacheable: true })
  }
  if (Object.hasOwn(filter, 'in')) {
    const inClause = buildInClause(quotedCol, filter.in)
    if (inClause !== undefined) ops.push(inClause)
  }
  for (const [key, operator] of COMPARISON_OPS) {
    if (Object.hasOwn(filter, key)) {
      ops.push({ sql: `${quotedCol} ${operator} ?`, params: [toSqliteParam(filter[key])], cacheable: true })
    }
  }
  if (Object.hasOwn(filter, 'not')) {
    ops.push(buildNotClause(spec, field, quotedCol, filter.not))
  }
  return ops
}

function buildColumnClause(
  spec: TableSpec,
  field: string,
  rawValue: WhereInput[string],
): SqlClause {
  const quotedCol = quoteId(field)
  if (rawValue === null) return { sql: `${quotedCol} IS NULL`, params: [], cacheable: true }
  if (!isDbColumnFilter(rawValue)) return { sql: `${quotedCol} = ?`, params: [toSqliteParam(rawValue)], cacheable: true }
  const ops = buildFilterOps(spec, field, quotedCol, rawValue)
  return combineClauses(ops, ' AND ') ?? { sql: `${quotedCol} = ?`, params: [null], cacheable: true }
}

function buildLogicalClause(
  spec: TableSpec,
  rawValue: unknown,
  joiner: ' AND ' | ' OR ',
): SqlClause | undefined {
  if (!Array.isArray(rawValue)) return undefined
  const nested: SqlClause[] = []
  for (const entry of rawValue) {
    if (!isPlainObject(entry)) continue
    const clause = buildWhereClause(spec, entry)
    if (clause !== undefined) nested.push(clause)
  }
  return combineClauses(nested, joiner)
}

function buildWhereClause(spec: TableSpec, where?: WhereInput): SqlClause | undefined {
  if (where === undefined) return undefined
  const clauses: SqlClause[] = []
  for (const [field, rawValue] of Object.entries(where)) {
    if (field === 'OR' || field === 'AND') {
      const logical = buildLogicalClause(spec, rawValue, field === 'OR' ? ' OR ' : ' AND ')
      if (logical !== undefined) clauses.push(logical)
      continue
    }
    if (!spec.columnSet.has(field)) continue
    clauses.push(buildColumnClause(spec, field, rawValue))
  }
  return combineClauses(clauses, ' AND ')
}

function buildOrderClause(spec: TableSpec, orderBy?: OrderByInput): string {
  if (orderBy === undefined) return ''
  const first = Object.entries(orderBy)[0]
  if (first === undefined) return ''
  const [field, direction] = first
  if (!spec.columnSet.has(field)) return ''
  return ` ORDER BY ${quoteId(field)} ${direction === 'asc' ? 'ASC' : 'DESC'}`
}

function prepareFields(spec: TableSpec, data: DbRow) {
  const prepared: DbRow = {}
  for (const [field, value] of Object.entries(data)) {
    if (value === undefined || !spec.columnSet.has(field)) continue
    if (value === null) prepared[field] = null
    else if (value instanceof Date) prepared[field] = value.toISOString()
    else if (spec.booleans.has(field)) prepared[field] = Boolean(value)
    else prepared[field] = value
  }
  return prepared
}

function buildSelectProjection(spec: TableSpec, selectedCols: string[] | null): string {
  if (selectedCols === null) return spec.selectAllSql
  if (selectedCols.length === 0) return '1'
  return selectedCols.map(quoteId).join(', ')
}

function appendWhere(baseSql: string, whereClause: SqlClause | undefined): string {
  if (whereClause === undefined) return baseSql
  return `${baseSql} WHERE ${whereClause.sql}`
}

function resolveSelectColumns(spec: TableSpec, select?: SelectInput): string[] | null {
  if (select === undefined) return null
  const cols: string[] = []
  for (const [field, enabled] of Object.entries(select)) {
    if (enabled === true && spec.columnSet.has(field)) cols.push(field)
  }
  return cols
}

export class DbClient {
  private readonly sqlite: BetterSqlite3.Database
  private readonly dbPath: string
  private worker: SqliteWorker | null = null
  private readonly statements = new Map<string, BetterSqlite3.Statement>()
  private transactionQueue: Promise<void> = Promise.resolve()
  private transactionWaiters = 0
  private asyncTransactionDepth = 0
  private inBatch = false
  private readonly inAsyncTransaction = new AsyncLocalStorage<{ active: boolean }>()

  /** Seals the secrets that runbooks and global variables save here. Set by whoever opens the profile's database. */
  secretVault?: RunbookSecretVault
  /** Empties the storage files of the app's windows. Not set while they can still hold logins that are not sealed. */
  clearWindowStorage?: () => Promise<void>

  /** Erases what is left of the data source secrets in this file and its copies, after they moved to the credentials store. */
  eraseMovedSourceSecrets?: () => Promise<void>

  readonly setting = this.createDelegate('setting')
  readonly auditLog = this.createDelegate('auditLog')
  readonly errorSource = this.createDelegate('errorSource')
  readonly errorIssue = this.createDelegate('errorIssue')
  readonly errorEvent = this.createDelegate('errorEvent')
  readonly incidentThread = this.createDelegate('incidentThread')
  readonly runbookAuthoringProposal = this.createDelegate('runbookAuthoringProposal')
  readonly agentQueuedMessage = this.createDelegate('agentQueuedMessage')
  readonly globalVariable = this.createDelegate('globalVariable')
  readonly runbook = this.createDelegate('runbook')
  readonly runbookAction = this.createDelegate('runbookAction')
  readonly investigationSession = this.createDelegate('investigationSession')
  readonly investigationTraceEntry = this.createDelegate('investigationTraceEntry')
  readonly investigationToolRun = this.createDelegate('investigationToolRun')
  readonly investigationReport = this.createDelegate('investigationReport')
  readonly legacyImportLedger = this.createDelegate('legacyImportLedger')
  readonly mcpServer = this.createDelegate('mcpServer')

  async retireLegacyTables(archiveAndVerify: (payload: string) => Promise<void>): Promise<void> {
    await retireDesktopTables(this.sqlite, archiveAndVerify).catch((error: unknown) => { throw toDatabaseError(error) })
  }

  constructor(options?: DbClientOptions) {
    const dbUrl = options?.datasources?.db?.url ?? 'file:bitsentry.db'
    this.dbPath = resolveDatabasePath(dbUrl)
    this.sqlite = new BetterSqlite3(this.dbPath)
    this.sqlite.pragma('foreign_keys = ON')
  }

  $connect(): Promise<void> {
    return Promise.resolve()
  }

  async $disconnect(): Promise<void> {
    const worker = this.worker
    this.worker = null
    await worker?.close()
    this.sqlite.close()
  }

  async $startWorker(): Promise<void> {
    if (this.worker !== null) return
    const worker = await SqliteWorker.start(this.dbPath, () => {
      if (this.worker !== worker) return
      this.worker = null
      this.sqlite.pragma('wal_autocheckpoint = 1000')
    })
    this.worker = worker
    this.sqlite.pragma('wal_autocheckpoint = 0')
  }

  async $queryRawInWorker<T = DbRow>(
    statement: string,
    ...parameters: SqliteParameter[]
  ): Promise<T[]> {
    if (this.worker === null) return this.$queryRaw<T>(statement, ...parameters)
    try {
      return await this.worker.all<T>(statement, parameters)
    } catch {
      return this.$queryRaw<T>(statement, ...parameters)
    }
  }

  /** Copies the whole database, including what is still in the write-ahead log, into a new file. */
  async $backup(destination: string): Promise<void> {
    // All pages in one step: a write by another process restarts a copy that is made in smaller steps.
    await this.sqlite.backup(destination, { progress: () => 0x7fffffff }).catch((error: unknown) => { throw toDatabaseError(error) })
  }

  $executeRawUnsafe(statement: string): Promise<null> {
    return this.write(() => {
      this.sqlite.exec(statement)
      return null
    })
  }

  $queryRawUnsafe<T = DbRow>(statement: string): Promise<T[]> {
    return this.query<T>(() => this.sqlite.prepare(statement), [])
  }

  $queryRaw<T = DbRow>(
    statement: RawSqlStatement,
    ...parameters: SqliteParameter[]
  ): Promise<T[]> {
    const sqlText = typeof statement === 'string' ? statement : statement.join('?')
    return this.query<T>(() => this.prepareCached(sqlText), parameters)
  }

  $executeRaw(
    statement: RawSqlStatement,
    ...parameters: SqliteParameter[]
  ): Promise<number> {
    const sqlText = typeof statement === 'string' ? statement : statement.join('?')
    return this.write(() => this.prepareCached(sqlText).run(...parameters).changes)
  }

  async $executeBatch(statements: { sql: string; parameters: (string | number | null)[] }[]): Promise<void> {
    await this.$batchSync(() => {
      for (const statement of statements) this.prepareCached(statement.sql).run(...statement.parameters)
    })
  }

  /** A query that changes rows, such as `UPDATE … RETURNING`, is a write. */
  private query<T>(prepare: () => BetterSqlite3.Statement, parameters: SqliteParameter[]): Promise<T[]> {
    const statement = runSql(prepare)
    const run = () => statement.all(...parameters) as T[]
    return statement.readonly ? Promise.resolve(runSql(run)) : this.write(run)
  }

  /** A write of another flow waits for an open `$transaction`, because a rollback would take the write with it. */
  private write<T>(operation: () => T): Promise<T> {
    // A batch rolls back only when the error is thrown while it runs.
    if (this.inBatch) return Promise.resolve(runSql(operation))
    if (this.asyncTransactionDepth === 0 || this.inAsyncTransaction.getStore()?.active === true) return settle(operation)
    return this.runSerialized(() => runSql(operation))
  }

  private async runSerialized<T>(operation: () => Promise<T> | T): Promise<T> {
    this.transactionWaiters += 1
    const previous = this.transactionQueue
    let release!: () => void
    this.transactionQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      await previous
      return await operation()
    } finally {
      this.transactionWaiters -= 1
      release()
    }
  }

  async $batchSync<T>(operation: () => T): Promise<T> {
    const batch = this.sqlite.transaction(() => {
      const isNested = this.inBatch
      this.inBatch = true
      try {
        return operation()
      } finally {
        this.inBatch = isNested
      }
    })
    if (this.inAsyncTransaction.getStore()?.active === true) return runSql(() => batch())
    if (this.asyncTransactionDepth === 0 && this.transactionWaiters === 0 && !this.sqlite.inTransaction) {
      return runSql(() => batch.immediate())
    }
    return this.runSerialized(() => runSql(() => batch.immediate()))
  }

  async $transaction<T>(operation: () => Promise<T>): Promise<T> {
    if (this.inAsyncTransaction.getStore()?.active === true) {
      throw new Error('Cannot start a nested DbClient.$transaction')
    }
    return this.runSerialized(async () => {
      this.asyncTransactionDepth += 1
      const context = { active: true }
      try {
        runSql(() => this.sqlite.exec('BEGIN IMMEDIATE'))
        try {
          const result = await this.inAsyncTransaction.run(context, operation)
          runSql(() => this.sqlite.exec('COMMIT'))
          return result
        } catch (error) {
          if (this.sqlite.inTransaction) this.sqlite.exec('ROLLBACK')
          throw error
        } finally {
          context.active = false
        }
      } finally {
        this.asyncTransactionDepth -= 1
      }
    })
  }

  private prepare(sqlText: string, cacheable = true): BetterSqlite3.Statement {
    return cacheable ? this.prepareCached(sqlText) : this.sqlite.prepare(sqlText)
  }

  private prepareCached(sqlText: string): BetterSqlite3.Statement {
    let statement = this.statements.get(sqlText)
    if (statement === undefined) {
      if (this.statements.size >= STATEMENT_CACHE_SIZE) {
        this.statements.delete(this.statements.keys().next().value ?? '')
      }
      statement = this.sqlite.prepare(sqlText)
    } else {
      this.statements.delete(sqlText)
    }
    this.statements.set(sqlText, statement)
    return statement
  }

  private createDelegate(model: ModelName): ModelDelegate {
    return {
      findUnique: (args: FindUniqueArgs) => settle(() => this.findFirst(model, args)),
      findFirst: (args?: FindManyArgs) => settle(() => this.findFirst(model, args ?? {})),
      findMany: (args?: FindManyArgs) => settle(() => this.findMany(model, args ?? {})),
      count: (args?: CountArgs) => settle(() => this.count(model, args ?? {})),
      create: (args: CreateArgs) => this.write(() => this.create(model, args)),
      update: (args: UpdateArgs) => this.write(() => this.update(model, args)),
      updateMany: (args: UpdateManyArgs) => this.write(() => this.updateMany(model, args)),
      delete: (args: DeleteArgs) => this.write(() => this.delete(model, args)),
      deleteMany: (args?: DeleteManyArgs) => this.write(() => this.deleteMany(model, args ?? {})),
      upsert: (args: UpsertArgs) => this.write(() => this.upsert(model, args)),
    }
  }

  private findFirst(model: ModelName, args: FindManyArgs): DbRow | null {
    return this.findMany(model, { ...args, take: 1 })[0] ?? null
  }

  private findMany(model: ModelName, args: FindManyArgs): DbRow[] {
    const spec = modelTables[model]
    const selectedCols = resolveSelectColumns(spec, args.select)
    const selectClause = buildSelectProjection(spec, selectedCols)
    const whereClause = buildWhereClause(spec, args.where)
    const params: SqliteParameter[] = whereClause === undefined ? [] : [...whereClause.params]
    let sqlText = appendWhere(`SELECT ${selectClause} FROM ${spec.quotedName}`, whereClause)
    sqlText += buildOrderClause(spec, args.orderBy)
    if (typeof args.take === 'number') {
      sqlText += ' LIMIT ?'
      params.push(args.take)
    }
    if (typeof args.skip === 'number' && args.skip !== 0) {
      sqlText += ' OFFSET ?'
      params.push(args.skip)
    }
    const rows = this.prepare(sqlText, whereClause?.cacheable ?? true).all(...params) as DbRow[]
    if (selectedCols !== null && selectedCols.length === 0) return rows.map(() => ({}))
    return rows.map((row) => hydrateRow(spec, row))
  }

  private count(model: ModelName, args: CountArgs): number {
    const spec = modelTables[model]
    const whereClause = buildWhereClause(spec, args.where)
    const sqlText = appendWhere(`SELECT count(*) AS "value" FROM ${spec.quotedName}`, whereClause)
    const row = this.prepare(sqlText, whereClause?.cacheable ?? true)
      .get(...(whereClause?.params ?? [])) as { value?: number } | undefined
    return row?.value ?? 0
  }

  private create(model: ModelName, args: CreateArgs): DbRow {
    const spec = modelTables[model]
    const prepared = prepareFields(spec, args.data)
    applyCreateDefaults(model, spec, prepared)
    const params = spec.columns.map((column) => toSqliteParam(prepared[column]))
    const rows = this.prepareCached(spec.insertSql).all(...params) as DbRow[]
    const created = rows[0]
    if (created === undefined) throw new Error(`${model}.create failed to fetch inserted row`)
    return hydrateRow(spec, created)
  }

  private update(model: ModelName, args: UpdateArgs): DbRow {
    const updated = this.updateReturning(model, args.where, args.data)
    if (updated === null) throw new Error(`${model}.update target not found`)
    return updated
  }

  private updateReturning(model: ModelName, where: WhereInput, data: DbRow): DbRow | null {
    const spec = modelTables[model]
    const whereClause = this.requireWhere(model, spec, where, 'update')
    const prepared = prepareFields(spec, data)
    if (spec.dates.has('updatedAt') && prepared.updatedAt === undefined) {
      prepared.updatedAt = new Date().toISOString()
    }
    const entries = Object.entries(prepared)
    if (entries.length === 0) return this.findFirst(model, { where })
    const setClause = entries.map(([col]) => `${quoteId(col)} = ?`).join(', ')
    const params = [...entries.map(([, val]) => toSqliteParam(val)), ...whereClause.params]
    const sqlText = `UPDATE ${spec.quotedName} SET ${setClause} WHERE ${whereClause.sql} RETURNING ${spec.selectAllSql}`
    const rows = this.prepare(sqlText, whereClause.cacheable).all(...params) as DbRow[]
    return rows[0] === undefined ? null : hydrateRow(spec, rows[0])
  }

  private updateMany(model: ModelName, args: UpdateManyArgs): BatchCount {
    const spec = modelTables[model]
    const prepared = prepareFields(spec, args.data)
    if (Object.keys(prepared).length === 0) return { count: 0 }
    if (spec.dates.has('updatedAt') && prepared.updatedAt === undefined) {
      prepared.updatedAt = new Date().toISOString()
    }
    const entries = Object.entries(prepared)
    const whereClause = buildWhereClause(spec, args.where)
    const setClause = entries.map(([col]) => `${quoteId(col)} = ?`).join(', ')
    const params = [...entries.map(([, val]) => toSqliteParam(val)), ...(whereClause?.params ?? [])]
    const sqlText = appendWhere(`UPDATE ${spec.quotedName} SET ${setClause}`, whereClause)
    return { count: this.prepare(sqlText, whereClause?.cacheable ?? true).run(...params).changes }
  }

  private delete(model: ModelName, args: DeleteArgs): DbRow {
    const spec = modelTables[model]
    const whereClause = this.requireWhere(model, spec, args.where, 'delete')
    const sqlText = `DELETE FROM ${spec.quotedName} WHERE ${whereClause.sql} RETURNING ${spec.selectAllSql}`
    const rows = this.prepare(sqlText, whereClause.cacheable).all(...whereClause.params) as DbRow[]
    const deleted = rows[0]
    if (deleted === undefined) throw new Error(`${model}.delete target not found`)
    return hydrateRow(spec, deleted)
  }

  private deleteMany(model: ModelName, args: DeleteManyArgs): BatchCount {
    const spec = modelTables[model]
    const whereClause = buildWhereClause(spec, args.where)
    const sqlText = appendWhere(`DELETE FROM ${spec.quotedName}`, whereClause)
    return { count: this.prepare(sqlText, whereClause?.cacheable ?? true).run(...(whereClause?.params ?? [])).changes }
  }

  private upsert(model: ModelName, args: UpsertArgs): DbRow {
    const updated = this.updateReturning(model, args.where, args.update)
    if (updated !== null) return updated
    return this.create(model, { data: args.create })
  }

  private requireWhere(model: ModelName, spec: TableSpec, where: WhereInput, operation: string): SqlClause {
    const whereClause = buildWhereClause(spec, where)
    if (whereClause === undefined) throw new Error(`${model}.${operation} requires where`)
    return whereClause
  }
}
