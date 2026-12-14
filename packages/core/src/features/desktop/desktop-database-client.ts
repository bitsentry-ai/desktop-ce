import { retireDesktopTables } from './desktop-retirement'
import { SqliteWorker } from './desktop-database-worker'
import BetterSqlite3 from 'better-sqlite3'
import { randomUUID } from 'crypto'
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  not,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import {
  integer,
  real,
  sqliteTable,
  text,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core'





type SqliteParameter = string | number | bigint | Buffer | null
type RawSqlStatement = string | TemplateStringsArray

const settingTable = sqliteTable('Setting', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  key: text('key').notNull(),
  value: text('value').notNull(),
  type: text('type'),
  description: text('description'),
  userId: integer('userId'),
  createdAt: text('createdAt'),
  updatedAt: text('updatedAt'),
})

const auditLogTable = sqliteTable('AuditLog', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  action: text('action').notNull(),
  userId: integer('userId'),
  details: text('details'),
  createdAt: text('createdAt').notNull(),
})











const errorSourceTable = sqliteTable('ErrorSource', {
  id: text('id').primaryKey(),
  sourceType: text('sourceType').notNull(),
  name: text('name').notNull(),
  accessTokenRef: text('accessTokenRef'),
  refreshTokenRef: text('refreshTokenRef'),
  expiresAt: text('expiresAt'),
  grantedScopes: text('grantedScopes').notNull(),
  configuration: text('configuration').notNull(),
  logLevelThreshold: text('logLevelThreshold').notNull(),
  additionalMetadata: text('additionalMetadata'),
  syncEnabled: integer('syncEnabled', { mode: 'boolean' }).notNull(),
  autoDiagnosisEnabled: integer('autoDiagnosisEnabled', { mode: 'boolean' }).notNull(),
  lastSyncAt: text('lastSyncAt'),
  lastSyncStatus: text('lastSyncStatus'),
  lastSyncError: text('lastSyncError'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const errorIssueTable = sqliteTable('ErrorIssue', {
  id: text('id').primaryKey(),
  sourceId: text('sourceId').notNull(),
  externalIssueId: text('externalIssueId').notNull(),
  externalShortId: text('externalShortId'),
  title: text('title').notNull(),
  culprit: text('culprit'),
  type: text('type'),
  metadata: text('metadata'),
  projectIdentifier: text('projectIdentifier'),
  level: text('level').notNull(),
  status: text('status').notNull(),
  isUnhandled: integer('isUnhandled', { mode: 'boolean' }),
  firstSeen: text('firstSeen').notNull(),
  lastSeen: text('lastSeen').notNull(),
  eventCount: integer('eventCount').notNull(),
  userCount: integer('userCount'),
  tags: text('tags'),
  environment: text('environment'),
  release: text('release'),
  platform: text('platform'),
  additionalMetadata: text('additionalMetadata'),
  diagnosisStatus: text('diagnosisStatus'),
  diagnosisResult: text('diagnosisResult'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const errorEventTable = sqliteTable('ErrorEvent', {
  id: text('id').primaryKey(),
  sourceId: text('sourceId').notNull(),
  issueId: text('issueId').notNull(),
  externalEventId: text('externalEventId').notNull(),
  timestamp: text('timestamp').notNull(),
  message: text('message'),
  exceptionType: text('exceptionType'),
  exceptionValue: text('exceptionValue'),
  exceptionMechanism: text('exceptionMechanism'),
  stacktrace: text('stacktrace'),
  inAppFrames: text('inAppFrames'),
  tags: text('tags'),
  contexts: text('contexts'),
  userContext: text('userContext'),
  requestContext: text('requestContext'),
  environment: text('environment'),
  release: text('release'),
  serverName: text('serverName'),
  traceId: text('traceId'),
  requestId: text('requestId'),
  transactionName: text('transactionName'),
  additionalMetadata: text('additionalMetadata'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})


const jobRunTable = sqliteTable('JobRun', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  status: text('status').notNull(),
  payload: text('payload'),
  result: text('result'),
  error: text('error'),
  attempt: integer('attempt').notNull(),
  maxAttempts: integer('maxAttempts').notNull(),
  timeoutMs: integer('timeoutMs').notNull(),
  scheduledAt: text('scheduledAt'),
  startedAt: text('startedAt'),
  completedAt: text('completedAt'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})



const telemetryDailyTable = sqliteTable('TelemetryDaily', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  telemetryDate: text('telemetryDate').notNull(),
  currentState: text('currentState').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const telemetryEntryTable = sqliteTable('TelemetryEntry', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  telemetryId: integer('telemetryId').notNull(),
  entryId: text('entryId'),
  entryIndex: text('entryIndex'),
  entryScore: real('entryScore'),
  entrySource: text('entrySource'),
  entryTimestamp: text('entryTimestamp').notNull(),
  fullLog: text('fullLog').notNull(),
  decoderName: text('decoderName'),
  location: text('location'),
  agentName: text('agentName'),
  agentIp: text('agentIp'),
  ruleId: integer('ruleId'),
  ruleDescription: text('ruleDescription'),
  ruleLevel: integer('ruleLevel'),
  processName: text('processName'),
  inputType: text('inputType'),
  hostname: text('hostname'),
  groups: text('groups'),
  ruleGroups: text('ruleGroups'),
  category: text('category').notNull(),
  state: text('state').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const diagnosisEntryTable = sqliteTable('DiagnosisEntry', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  telemetryEntryId: integer('telemetryEntryId'),
  currentState: text('currentState').notNull(),
  stateHistory: text('stateHistory').notNull(),
  stateTexts: text('stateTexts'),
  sourceCategory: text('sourceCategory').notNull(),
  sourceKind: text('sourceKind').notNull(),
  logLevel: text('logLevel').notNull(),
  severity: text('severity').notNull(),
  category: text('category').notNull(),
  categoryConfidence: real('categoryConfidence'),
  description: text('description'),
  environment: text('environment'),
  sourceMetadata: text('sourceMetadata'),
  normalizedData: text('normalizedData'),
  verificationData: text('verificationData'),
  debugPayload: text('debugPayload'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const diagnosisEntrySourceRefTable = sqliteTable('DiagnosisEntrySourceRef', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  diagnosisEntryId: integer('diagnosisEntryId').notNull(),
  sourceTableName: text('sourceTableName').notNull(),
  sourceFieldName: text('sourceFieldName').notNull(),
  sourceKeyValue: text('sourceKeyValue').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})



const jobScheduleTable = sqliteTable('JobSchedule', {
  jobKey: text('jobKey').primaryKey(),
  cronExpression: text('cronExpression').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  lastRunAt: text('lastRunAt'),
  nextRunAt: text('nextRunAt'),
  catchUpWindowHours: integer('catchUpWindowHours').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const incidentThreadTable = sqliteTable('IncidentThread', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  prompt: text('prompt').notNull(),
  state: text('state').notNull(),
  sessionId: text('sessionId'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
  archivedAt: text('archivedAt'),
  deletedAt: text('deletedAt'),
  lastMessagePreview: text('lastMessagePreview'),
})

const incidentMessageTable = sqliteTable('IncidentMessage', {
  id: text('id').primaryKey(),
  threadId: text('threadId').notNull(),
  sortOrder: integer('sortOrder').notNull(),
  kind: text('kind').notNull(),
  text: text('text'),
  streamText: text('streamText'),
  toolCallsJson: text('toolCallsJson'),
  finalText: text('finalText'),
  status: text('status'),
  errorMsg: text('errorMsg'),
  messageJson: text('messageJson'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const runbookAuthoringProposalTable = sqliteTable('RunbookAuthoringProposal', {
  id: text('id').primaryKey(),
  incidentThreadId: text('incidentThreadId').notNull(),
  artifactId: text('artifactId').notNull(),
  artifactVersion: integer('artifactVersion').notNull(),
  proposalJson: text('proposalJson').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const agentQueuedMessageTable = sqliteTable('AgentQueuedMessage', {
  id: text('id').primaryKey(),
  incidentThreadId: text('incidentThreadId').notNull(),
  position: integer('position').notNull(),
  inputJson: text('inputJson').notNull(),
  queuedAt: text('queuedAt').notNull(),
  held: integer('held', { mode: 'boolean' }).notNull(),
})

const globalVariableTable = sqliteTable('GlobalVariable', {
  id: text('id').primaryKey(),
  key: text('key').notNull(),
  value: text('value'),
  valueRef: text('valueRef'),
  description: text('description'),
  secure: integer('secure', { mode: 'boolean' }).notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const runbookTable = sqliteTable('Runbook', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  idleTimeout: integer('idleTimeout'),
  revisionNumber: integer('revisionNumber').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
  deletedAt: text('deletedAt'),
})

const runbookActionTable = sqliteTable('RunbookAction', {
  id: text('id').primaryKey(),
  runbookId: text('runbookId').notNull(),
  sortOrder: integer('sortOrder').notNull(),
  type: text('type').notNull(),
  title: text('title').notNull(),
  command: text('command'),
  prompt: text('prompt'),
  llmProviderKey: text('llmProviderKey'),
  llmModel: text('llmModel'),
  url: text('url'),
  method: text('method'),
  headersJson: text('headersJson'),
  body: text('body'),
  query: text('query'),
  sourceId: text('sourceId'),
  parametersJson: text('parametersJson'),
  logFilterJson: text('logFilterJson'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const runbookVersionTable = sqliteTable('RunbookVersion', {
  id: text('id').primaryKey(),
  runbookId: text('runbookId').notNull(),
  versionNumber: integer('versionNumber').notNull(),
  isLatest: integer('isLatest', { mode: 'boolean' }).notNull(),
  actionsJson: text('actionsJson').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})





const investigationSessionTable = sqliteTable('InvestigationSession', {
  id: text('id').primaryKey(),
  runbookId: text('runbookId').notNull(),
  runbookVersionId: text('runbookVersionId'),
  runbookTitle: text('runbookTitle').notNull(),
  runbookRequestKey: text('runbookRequestKey'),
  runbookRevisionNumber: integer('runbookRevisionNumber'),
  runbookContextJson: text('runbookContextJson'),
  executionId: text('executionId'),
  incidentThreadId: text('incidentThreadId'),
  executionSnapshotJson: text('executionSnapshotJson'),
  status: text('status').notNull(),
  startedAt: text('startedAt').notNull(),
  completedAt: text('completedAt'),
  prompt: text('prompt').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const investigationTraceEntryTable = sqliteTable('InvestigationTraceEntry', {
  id: text('id').primaryKey(),
  investigationSessionId: text('investigationSessionId').notNull(),
  content: text('content').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const investigationToolRunTable = sqliteTable('InvestigationToolRun', {
  id: text('id').primaryKey(),
  investigationSessionId: text('investigationSessionId').notNull(),
  sortOrder: integer('sortOrder').notNull(),
  toolCallId: text('toolCallId').notNull(),
  toolName: text('toolName').notNull(),
  state: text('state').notNull(),
  output: text('output'),
  error: text('error'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})

const investigationReportTable = sqliteTable('InvestigationReport', {
  id: text('id').primaryKey(),
  investigationSessionId: text('investigationSessionId').notNull(),
  content: text('content').notNull(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})


const legacyImportLedgerTable = sqliteTable('LegacyImportLedger', {
  key: text('key').primaryKey(),
  importedAt: text('importedAt').notNull(),
  payloadJson: text('payloadJson'),
})

const modelTables = {
  setting: settingTable,
  auditLog: auditLogTable,
  errorSource: errorSourceTable,
  errorIssue: errorIssueTable,
  errorEvent: errorEventTable,
  jobRun: jobRunTable,
  telemetryDaily: telemetryDailyTable,
  telemetryEntry: telemetryEntryTable,
  diagnosisEntry: diagnosisEntryTable,
  diagnosisEntrySourceRef: diagnosisEntrySourceRefTable,
  jobSchedule: jobScheduleTable,
  incidentThread: incidentThreadTable,
  incidentMessage: incidentMessageTable,
  runbookAuthoringProposal: runbookAuthoringProposalTable,
  agentQueuedMessage: agentQueuedMessageTable,
  globalVariable: globalVariableTable,
  runbook: runbookTable,
  runbookAction: runbookActionTable,
  runbookVersion: runbookVersionTable,
  investigationSession: investigationSessionTable,
  investigationTraceEntry: investigationTraceEntryTable,
  investigationToolRun: investigationToolRunTable,
  investigationReport: investigationReportTable,
  legacyImportLedger: legacyImportLedgerTable,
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
type IncludeInput = { [key: string]: boolean | undefined }
type OrderByInput = { [key: string]: 'asc' | 'desc' | undefined }

export interface FindManyArgs {
  where?: WhereInput
  include?: IncludeInput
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
  include?: IncludeInput
  select?: SelectInput
}

export interface UpdateArgs {
  where: WhereInput
  data: DbRow
  include?: IncludeInput
  select?: SelectInput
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

export interface GroupByArgs {
  by: string[]
  where?: WhereInput
  _count?: true | { _all?: boolean }
}

export interface UpsertArgs {
  where: WhereInput
  create: DbRow
  update: DbRow
}

export type GroupRow = {
  [key: string]: SqliteCellValue | number | { _all: number } | undefined
  _count?: number | { _all: number }
}

interface ModelDelegate {
  findUnique(args: FindUniqueArgs): Promise<DbRow | null>
  findFirst(args?: FindManyArgs): Promise<DbRow | null>
  findMany(args?: FindManyArgs): Promise<DbRow[]>
  count(args?: CountArgs): Promise<number>
  create(args: CreateArgs): Promise<DbRow>
  update(args: UpdateArgs): Promise<DbRow>
  updateMany(args: UpdateManyArgs): Promise<{ count: number }>
  delete(args: DeleteArgs): Promise<DbRow>
  deleteMany(args?: DeleteManyArgs): Promise<{ count: number }>
  groupBy(args: GroupByArgs): Promise<GroupRow[]>
  upsert(args: UpsertArgs): Promise<DbRow>
}

function combineSqlConditions(conditions: SQL[]): SQL | undefined {
  if (conditions.length === 0) {
    return undefined
  }

  if (conditions.length === 1) {
    return conditions[0]
  }

  return and(...conditions)
}

function combineSqlOrConditions(conditions: SQL[]): SQL | undefined {
  if (conditions.length === 0) {
    return undefined
  }

  if (conditions.length === 1) {
    return conditions[0]
  }

  return or(...conditions)
}

function toSqlLikeText(value: unknown): string {
  if (value == null) {
    return ''
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value)
  }

  return JSON.stringify(value)
}


function getModelColumn(model: ModelName, field: string): AnySQLiteColumn | undefined {
  const columns: Record<string, AnySQLiteColumn | undefined> = modelColumns[model]
  return columns[field]
}

function hasOwnKey(value: DbColumnFilter | DbRow, key: string): boolean {
  return Object.hasOwn(value, key)
}

function setDefaultValue(
  output: DbRow,
  key: string,
  value: SqliteCellValue,
): void {
  if (output[key] === undefined) {
    output[key] = value
  }
}

function setUuidDefault(output: DbRow): void {
  setDefaultValue(output, 'id', randomUUID())
}

function applyErrorSourceCreateDefaults(output: DbRow): void {
  setUuidDefault(output)
  setDefaultValue(output, 'syncEnabled', true)
  setDefaultValue(output, 'autoDiagnosisEnabled', false)
  setDefaultValue(output, 'grantedScopes', '[]')
  setDefaultValue(output, 'configuration', '{}')
}

function applyDiagnosisEntryCreateDefaults(output: DbRow): void {
  setDefaultValue(output, 'sourceCategory', 'telemetry')
  setDefaultValue(output, 'sourceKind', 'telemetry_entry')
  setDefaultValue(output, 'logLevel', 'infrastructure')
  setDefaultValue(output, 'severity', 'unknown')
  setDefaultValue(output, 'category', 'unknown')
  setDefaultValue(output, 'stateTexts', '{}')
  setDefaultValue(output, 'stateHistory', '[]')
  setDefaultValue(output, 'currentState', 'pending')
}

function applyModelCreateDefaults(model: ModelName, output: DbRow): void {
  if (model === 'setting') {
    setDefaultValue(output, 'type', 'string')
    return
  }
  if (model === 'errorSource') {
    applyErrorSourceCreateDefaults(output)
    return
  }
  if (model === 'errorIssue') {
    setUuidDefault(output)
    setDefaultValue(output, 'eventCount', 1)
    return
  }
  if (model === 'errorEvent') {
    setUuidDefault(output)
    return
  }
  if (model === 'diagnosisEntry') {
    applyDiagnosisEntryCreateDefaults(output)
  }
}

function applyTimestampCreateDefaults(model: ModelName, output: DbRow): void {
  const now = new Date().toISOString()
  if (dateColumnsByModel[model].has('createdAt')) {
    setDefaultValue(output, 'createdAt', now)
  }
  if (dateColumnsByModel[model].has('updatedAt')) {
    setDefaultValue(output, 'updatedAt', now)
  }
}

function hydrateDateField(value: SqliteCellValue): SqliteCellValue {
  if (value instanceof Date) return value
  const asDate = new Date(toSqlLikeText(value))
  if (!Number.isNaN(asDate.getTime())) return asDate
  return value
}

function hydrateBooleanField(value: SqliteCellValue): SqliteCellValue {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value !== '0' && value.toLowerCase() !== 'false'
  return value
}

export interface DbClientOptions {
  datasources?: {
    db?: {
      url?: string
    }
  }
  log?: unknown
}

const modelColumns: Record<ModelName, Record<string, AnySQLiteColumn>> = {
  setting: getTableColumns(settingTable),
  auditLog: getTableColumns(auditLogTable),
  errorSource: getTableColumns(errorSourceTable),
  errorIssue: getTableColumns(errorIssueTable),
  errorEvent: getTableColumns(errorEventTable),
  jobRun: getTableColumns(jobRunTable),
  telemetryDaily: getTableColumns(telemetryDailyTable),
  telemetryEntry: getTableColumns(telemetryEntryTable),
  diagnosisEntry: getTableColumns(diagnosisEntryTable),
  diagnosisEntrySourceRef: getTableColumns(diagnosisEntrySourceRefTable),
  jobSchedule: getTableColumns(jobScheduleTable),
  incidentThread: getTableColumns(incidentThreadTable),
  incidentMessage: getTableColumns(incidentMessageTable),
  runbookAuthoringProposal: getTableColumns(runbookAuthoringProposalTable),
  agentQueuedMessage: getTableColumns(agentQueuedMessageTable),
  globalVariable: getTableColumns(globalVariableTable),
  runbook: getTableColumns(runbookTable),
  runbookAction: getTableColumns(runbookActionTable),
  runbookVersion: getTableColumns(runbookVersionTable),
  investigationSession: getTableColumns(investigationSessionTable),
  investigationTraceEntry: getTableColumns(investigationTraceEntryTable),
  investigationToolRun: getTableColumns(investigationToolRunTable),
  investigationReport: getTableColumns(investigationReportTable),
  legacyImportLedger: getTableColumns(legacyImportLedgerTable),
}

const dateColumnsByModel: Record<ModelName, Set<string>> = {
  setting: new Set(['createdAt', 'updatedAt']),
  auditLog: new Set(['createdAt']),
  errorSource: new Set(['expiresAt', 'lastSyncAt', 'createdAt', 'updatedAt']),
  errorIssue: new Set(['firstSeen', 'lastSeen', 'createdAt', 'updatedAt']),
  errorEvent: new Set(['timestamp', 'createdAt', 'updatedAt']),
  jobRun: new Set(['scheduledAt', 'startedAt', 'completedAt', 'createdAt', 'updatedAt']),
  telemetryDaily: new Set(['createdAt', 'updatedAt']),
  telemetryEntry: new Set(['entryTimestamp', 'createdAt', 'updatedAt']),
  diagnosisEntry: new Set(['createdAt', 'updatedAt']),
  diagnosisEntrySourceRef: new Set(['createdAt', 'updatedAt']),
  jobSchedule: new Set(['lastRunAt', 'nextRunAt', 'createdAt', 'updatedAt']),
  incidentThread: new Set(['createdAt', 'updatedAt', 'archivedAt', 'deletedAt']),
  incidentMessage: new Set(['createdAt', 'updatedAt']),
  runbookAuthoringProposal: new Set(['createdAt', 'updatedAt']),
  agentQueuedMessage: new Set(),
  globalVariable: new Set(['createdAt', 'updatedAt']),
  runbook: new Set(['createdAt', 'updatedAt', 'deletedAt']),
  runbookAction: new Set(['createdAt', 'updatedAt']),
  runbookVersion: new Set(['createdAt', 'updatedAt']),
  investigationSession: new Set(['startedAt', 'completedAt', 'createdAt', 'updatedAt']),
  investigationTraceEntry: new Set(['createdAt', 'updatedAt']),
  investigationToolRun: new Set(['createdAt', 'updatedAt']),
  investigationReport: new Set(['createdAt', 'updatedAt']),
  legacyImportLedger: new Set(['importedAt']),
}

const booleanColumnsByModel: Record<ModelName, Set<string>> = {
  setting: new Set(),
  auditLog: new Set(),
  errorSource: new Set(['syncEnabled', 'autoDiagnosisEnabled']),
  errorIssue: new Set(['isUnhandled']),
  errorEvent: new Set(),
  jobRun: new Set(),
  telemetryDaily: new Set(),
  telemetryEntry: new Set(),
  diagnosisEntry: new Set(),
  diagnosisEntrySourceRef: new Set(),
  jobSchedule: new Set(['enabled']),
  incidentThread: new Set(),
  incidentMessage: new Set(),
  runbookAuthoringProposal: new Set(),
  agentQueuedMessage: new Set(['held']),
  globalVariable: new Set(['secure']),
  runbook: new Set(),
  runbookAction: new Set(),
  runbookVersion: new Set(['isLatest']),
  investigationSession: new Set(),
  investigationTraceEntry: new Set(),
  investigationToolRun: new Set(),
  investigationReport: new Set(),
  legacyImportLedger: new Set(),
}

const STATEMENT_CACHE_SIZE = 200

function resolveDatabasePath(url: string): string {
  if (!url.startsWith('file:')) return url
  return decodeURIComponent(url.slice('file:'.length))
}

function normalizeSqliteValue(
  value: ColumnFilter | readonly WhereInput[] | null | undefined,
): SqliteCellValue {
  if (value === null || value === undefined) {
    return null
  }
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (typeof value === 'object') {
    return null
  }
  return value
}

function isDbColumnFilter(value: WhereInput[string]): value is DbColumnFilter {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

function isPlainObject(value: unknown): value is DbRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

export class DbClient {
  private readonly sqlite: BetterSqlite3.Database
  private readonly db: BetterSQLite3Database<typeof modelTables>
  private readonly dbPath: string
  private worker: SqliteWorker | null = null
  private readonly statements = new Map<string, BetterSqlite3.Statement>()

  readonly setting = this.createDelegate('setting')
  readonly auditLog = this.createDelegate('auditLog')
  readonly errorSource = this.createDelegate('errorSource')
  readonly errorIssue = this.createDelegate('errorIssue')
  readonly errorEvent = this.createDelegate('errorEvent')
  readonly jobRun = this.createDelegate('jobRun')
  readonly telemetryDaily = this.createDelegate('telemetryDaily')
  readonly telemetryEntry = this.createDelegate('telemetryEntry')
  readonly diagnosisEntry = this.createDelegate('diagnosisEntry')
  readonly diagnosisEntrySourceRef = this.createDelegate('diagnosisEntrySourceRef')
  readonly jobSchedule = this.createDelegate('jobSchedule')
  readonly incidentThread = this.createDelegate('incidentThread')
  readonly runbookAuthoringProposal = this.createDelegate('runbookAuthoringProposal')
  readonly agentQueuedMessage = this.createDelegate('agentQueuedMessage')
  readonly globalVariable = this.createDelegate('globalVariable')
  readonly runbook = this.createDelegate('runbook')
  readonly runbookAction = this.createDelegate('runbookAction')
  readonly runbookVersion = this.createDelegate('runbookVersion')
  readonly investigationSession = this.createDelegate('investigationSession')
  readonly investigationTraceEntry = this.createDelegate('investigationTraceEntry')
  readonly investigationToolRun = this.createDelegate('investigationToolRun')
  readonly investigationReport = this.createDelegate('investigationReport')
  readonly legacyImportLedger = this.createDelegate('legacyImportLedger')

  async retireLegacyTables(archiveAndVerify: (payload: string) => Promise<void>): Promise<void> {
    await retireDesktopTables(this.sqlite, archiveAndVerify)
  }

  constructor(options?: DbClientOptions) {
    const dbUrl = options?.datasources?.db?.url ?? 'file:bitsentry.db'
    this.dbPath = resolveDatabasePath(dbUrl)
    this.sqlite = new BetterSqlite3(this.dbPath)
    this.sqlite.pragma('foreign_keys = ON')
    this.db = drizzle(this.sqlite, { schema: modelTables })
  }

  $connect(): Promise<void> {
    // better-sqlite3 opens on construction
    return Promise.resolve()
  }

  async $disconnect(): Promise<void> {
    const worker = this.worker
    this.worker = null
    await worker?.close()
    this.sqlite.close()
  }

  /**
   * Starts the worker connection that takes over WAL checkpoints and
   * `$queryRawInWorker`. Until it is ready, or after it exits, both run here.
   */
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

  /** Read-only query on the worker connection; it sees only committed data. */
  async $queryRawInWorker<T = DbRow>(
    statement: string,
    ...parameters: SqliteParameter[]
  ): Promise<T[]> {
    if (this.worker === null) return this.$queryRaw<T>(statement, ...parameters)
    try {
      return await this.worker.all<T>(statement, parameters)
    } catch {
      // A read cut off by the worker exiting reruns here; a real SQL error fails again here.
      return this.$queryRaw<T>(statement, ...parameters)
    }
  }

  $executeRawUnsafe(statement: string): Promise<null> {
    this.sqlite.exec(statement)
    return Promise.resolve(null)
  }

  $queryRawUnsafe<T = DbRow>(
    statement: string,
  ): Promise<T[]> {
    const prepared = this.sqlite.prepare(statement)
    const rows = prepared.all() as T[]
    return Promise.resolve(rows)
  }

  /** Parameterized single-statement query for operational stores (supports positional or tagged-template SQL). */
  $queryRaw<T = DbRow>(
    statement: RawSqlStatement,
    ...parameters: SqliteParameter[]
  ): Promise<T[]> {
    const sql = typeof statement === 'string' ? statement : statement.join('?')
    return Promise.resolve(this.prepareCached(sql).all(...parameters) as T[])
  }

  /** Parameterized single-statement mutation for operational stores (supports positional or tagged-template SQL). */
  $executeRaw(
    statement: RawSqlStatement,
    ...parameters: SqliteParameter[]
  ): Promise<number> {
    const sql = typeof statement === 'string' ? statement : statement.join('?')
    return Promise.resolve(this.prepareCached(sql).run(...parameters).changes)
  }

  /** Synchronous transaction: unrelated async IPC work cannot join this batch. */
  $executeBatch(statements: { sql: string; parameters: (string | number | null)[] }[]): Promise<void> {
    this.sqlite.transaction(() => {
      for (const statement of statements) this.prepareCached(statement.sql).run(...statement.parameters)
    }).immediate()
    return Promise.resolve()
  }

  // Compiling an upsert costs more than running it, and a message save repeats one per row.
  private prepareCached(sql: string): BetterSqlite3.Statement {
    let statement = this.statements.get(sql)
    if (statement === undefined) {
      if (this.statements.size >= STATEMENT_CACHE_SIZE) this.statements.delete(this.statements.keys().next().value ?? '')
      statement = this.sqlite.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  async $transaction<T>(operation: () => Promise<T>): Promise<T> {
    this.sqlite.exec('BEGIN IMMEDIATE')
    try {
      const result = await operation()
      this.sqlite.exec('COMMIT')
      return result
    } catch (error) {
      this.sqlite.exec('ROLLBACK')
      throw error
    }
  }

  private createDelegate(model: ModelName): ModelDelegate {
    return {
      findUnique: (args: FindUniqueArgs) => this.findUnique(model, args),
      findFirst: (args?: FindManyArgs) => this.findFirst(model, args ?? {}),
      findMany: (args?: FindManyArgs) => this.findMany(model, args ?? {}),
      count: (args?: CountArgs) => this.count(model, args ?? {}),
      create: (args: CreateArgs) => this.create(model, args),
      update: (args: UpdateArgs) => this.update(model, args),
      updateMany: (args: UpdateManyArgs) => this.updateMany(model, args),
      delete: (args: DeleteArgs) => this.delete(model, args),
      deleteMany: (args?: DeleteManyArgs) => this.deleteMany(model, args ?? {}),
      groupBy: (args: GroupByArgs) => this.groupBy(model, args),
      upsert: (args: UpsertArgs) => this.upsert(model, args),
    }
  }

  private async findUnique(model: ModelName, args: FindUniqueArgs): Promise<DbRow | null> {
    const rows = await this.findMany(model, { ...args, take: 1 })
    return rows[0] ?? null
  }

  private async findFirst(model: ModelName, args: FindManyArgs): Promise<DbRow | null> {
    const rows = await this.findMany(model, { ...args, take: 1 })
    return rows[0] ?? null
  }

  private async findMany(model: ModelName, args: FindManyArgs): Promise<DbRow[]> {
    const table = modelTables[model]
    const whereExpr = this.buildWhere(model, args.where)
    const orderExpr = this.buildOrder(model, args.orderBy)

    let query = this.db.select().from(table).$dynamic()

    if (whereExpr !== undefined) query = query.where(whereExpr)
    if (orderExpr !== undefined) query = query.orderBy(orderExpr)
    if (typeof args.take === 'number') query = query.limit(args.take)
    if (typeof args.skip === 'number') query = query.offset(args.skip)

    const baseRows = query.all().map((row) => this.hydrateRow(model, row))

    let rowsWithInclude = baseRows
    if (args.include !== undefined) {
      const include = args.include
      rowsWithInclude = await Promise.all(
        baseRows.map((row) => this.applyInclude(model, row, include)),
      )
    }

    if (args.select === undefined) return rowsWithInclude
    const select = args.select
    return rowsWithInclude.map((row) => this.applySelect(row, select))
  }

  private count(model: ModelName, args: CountArgs): Promise<number> {
    const whereExpr = this.buildWhere(model, args.where)

    let query = this.db
      .select({ value: sql<number>`count(*)` })
      .from(modelTables[model])
      .$dynamic()

    if (whereExpr !== undefined) query = query.where(whereExpr)

    const row = query.get()
    return Promise.resolve(row?.value ?? 0)
  }

  private async create(model: ModelName, args: CreateArgs): Promise<DbRow> {
    const prepared = this.applyCreateDefaults(model, this.prepareData(model, args.data))
    const result = this.db.insert(modelTables[model]).values(prepared).run()

    let where: WhereInput | null = null
    if (prepared.id !== undefined) {
      where = { id: prepared.id }
    } else if (result.lastInsertRowid !== undefined) {
      where = { id: Number(result.lastInsertRowid) }
    } else if (prepared.key !== undefined) {
      where = { key: prepared.key }
    }

    if (where === null) {
      if (args.select !== undefined) {
        return this.applySelect(prepared, args.select)
      }

      return prepared
    }

    const created = await this.findUnique(model, {
      where,
      include: args.include,
      select: args.select,
    })

    if (created === null) {
      throw new Error(`${model}.create failed to fetch inserted row`)
    }
    return created
  }

  private async update(model: ModelName, args: UpdateArgs): Promise<DbRow> {
    const existing = await this.findFirst(model, { where: args.where })
    if (existing === null) {
      throw new Error(`${model}.update target not found`)
    }

    const prepared = this.applyUpdateDefaults(model, this.prepareData(model, args.data))
    if (Object.keys(prepared).length > 0) {
      const whereExpr = this.buildWhere(model, args.where)
      if (whereExpr === undefined) {
        throw new Error(`${model}.update requires where`)
      }
      this.db.update(modelTables[model]).set(prepared).where(whereExpr).run()
    }

    const pkValue = existing.id
    let followupWhere = args.where
    if (pkValue !== undefined) {
      followupWhere = { id: pkValue }
    }
    const updated = await this.findUnique(model, {
      where: followupWhere,
      include: args.include,
      select: args.select,
    })
    if (updated === null) {
      throw new Error(`${model}.update failed to fetch updated row`)
    }
    return updated
  }

  private updateMany(model: ModelName, args: UpdateManyArgs): Promise<{ count: number }> {
    const preparedBase = this.prepareData(model, args.data)
    if (Object.keys(preparedBase).length === 0) return Promise.resolve({ count: 0 })
    const prepared = this.applyUpdateDefaults(model, preparedBase)

    let query = this.db.update(modelTables[model]).set(prepared).$dynamic()
    const whereExpr = this.buildWhere(model, args.where)
    if (whereExpr !== undefined) query = query.where(whereExpr)

    const result = query.run()
    return Promise.resolve({ count: result.changes })
  }

  private async delete(model: ModelName, args: DeleteArgs): Promise<DbRow> {
    const existing = await this.findFirst(model, { where: args.where })
    if (existing === null) {
      throw new Error(`${model}.delete target not found`)
    }
    const whereExpr = this.buildWhere(model, args.where)
    if (whereExpr === undefined) {
      throw new Error(`${model}.delete requires where`)
    }
    this.db.delete(modelTables[model]).where(whereExpr).run()
    return existing
  }

  private deleteMany(model: ModelName, args: DeleteManyArgs): Promise<{ count: number }> {
    let query = this.db.delete(modelTables[model]).$dynamic()
    const whereExpr = this.buildWhere(model, args.where)
    if (whereExpr !== undefined) query = query.where(whereExpr)
    const result = query.run()
    return Promise.resolve({ count: result.changes })
  }

  private async upsert(model: ModelName, args: UpsertArgs): Promise<DbRow> {
    const existing = await this.findUnique(model, { where: args.where })
    if (existing !== null) {
      return this.update(model, { where: args.where, data: args.update })
    }
    return this.create(model, { data: args.create })
  }

  private groupBy(model: ModelName, args: GroupByArgs): Promise<GroupRow[]> {
    const groupField = args.by[0]
    if (groupField.length === 0) return Promise.resolve([])

    const column = getModelColumn(model, groupField)
    if (column === undefined) return Promise.resolve([])

    let query = this.db
      .select({
        groupValue: column,
        count: sql<number>`count(*)`,
      })
      .from(modelTables[model])
      .$dynamic()

    const whereExpr = this.buildWhere(model, args.where)
    if (whereExpr !== undefined) query = query.where(whereExpr)

    query = query.groupBy(column)

    const rows = query.all() as Array<{ groupValue: SqliteCellValue | null; count: number }>
    const countAsObject = isPlainObject(args._count)

    const grouped = rows.map((row) => {
      const value = this.hydrateField(model, groupField, row.groupValue ?? null)
      const countValue = row.count
      return { _count: countAsObject ? { _all: countValue } : countValue, [groupField]: value }
    })
    return Promise.resolve(grouped)
  }

  private buildWhere(model: ModelName, where?: WhereInput): SQL | undefined {
    if (where === undefined || Object.keys(where).length === 0) return undefined

    const conditions: SQL[] = []

    for (const [field, rawValue] of Object.entries(where)) {
      if (field === 'OR') {
        this.addLogicalCondition(model, conditions, rawValue, 'OR')
        continue
      }

      if (field === 'AND') {
        this.addLogicalCondition(model, conditions, rawValue, 'AND')
        continue
      }

      const column = getModelColumn(model, field)
      if (column === undefined) continue

      const condition = this.buildColumnCondition(model, field, column, rawValue)
      if (condition !== undefined) conditions.push(condition)
    }

    return combineSqlConditions(conditions)
  }

  private addLogicalCondition(
    model: ModelName,
    conditions: SQL[],
    rawValue: unknown,
    operator: 'AND' | 'OR',
  ): void {
    if (!Array.isArray(rawValue)) {
      return
    }

    const nestedConditions: SQL[] = []
    for (const entry of rawValue) {
      if (!isPlainObject(entry)) {
        continue
      }

      const condition = this.buildWhere(model, entry)
      if (condition !== undefined) {
        nestedConditions.push(condition)
      }
    }

    let combined: SQL | undefined
    if (operator === 'OR') {
      combined = combineSqlOrConditions(nestedConditions)
    } else {
      combined = combineSqlConditions(nestedConditions)
    }

    if (combined !== undefined) {
      conditions.push(combined)
    }
  }

  private buildColumnCondition(
    model: ModelName,
    field: string,
    column: AnySQLiteColumn,
    rawValue: WhereInput[string],
  ): SQL | undefined {
    if (rawValue === null) {
      return isNull(column)
    }

    if (!isDbColumnFilter(rawValue)) {
      return eq(column, normalizeSqliteValue(rawValue ?? null))
    }

    const operations: SQL[] = []
    this.addEqualsOperation(operations, column, rawValue)
    this.addTextMatchOperation(operations, column, rawValue, 'contains')
    this.addTextMatchOperation(operations, column, rawValue, 'startsWith')
    this.addInOperation(operations, column, rawValue)
    this.addComparisonOperation(operations, column, rawValue, 'gte')
    this.addComparisonOperation(operations, column, rawValue, 'lte')
    this.addComparisonOperation(operations, column, rawValue, 'gt')
    this.addComparisonOperation(operations, column, rawValue, 'lt')
    this.addNotOperation(model, field, operations, column, rawValue)

    if (operations.length === 0) {
      return eq(column, normalizeSqliteValue(rawValue ?? null))
    }
    return combineSqlConditions(operations)
  }

  private addEqualsOperation(
    operations: SQL[],
    column: AnySQLiteColumn,
    rawValue: DbColumnFilter,
  ): void {
    if (!hasOwnKey(rawValue, 'equals')) return
    const equalsValue = rawValue.equals
    if (equalsValue === null || equalsValue === undefined) {
      operations.push(isNull(column))
      return
    }

    operations.push(eq(column, normalizeSqliteValue(equalsValue)))
  }

  private addTextMatchOperation(
    operations: SQL[],
    column: AnySQLiteColumn,
    rawValue: DbColumnFilter,
    operation: 'contains' | 'startsWith',
  ): void {
    if (!hasOwnKey(rawValue, operation)) return
    const value = rawValue[operation] ?? null
    if (operation === 'contains') {
      operations.push(like(column, `%${toSqlLikeText(value)}%`))
      return
    }

    operations.push(like(column, `${toSqlLikeText(value)}%`))
  }

  private addInOperation(
    operations: SQL[],
    column: AnySQLiteColumn,
    rawValue: DbColumnFilter,
  ): void {
    if (!hasOwnKey(rawValue, 'in')) return
    const inValue = rawValue.in
    if (!Array.isArray(inValue)) return

    const normalized = inValue.map((item) => normalizeSqliteValue(item))
    if (normalized.length === 0) {
      operations.push(sql`1 = 0`)
      return
    }

    operations.push(inArray(column, normalized))
  }

  private addComparisonOperation(
    operations: SQL[],
    column: AnySQLiteColumn,
    rawValue: DbColumnFilter,
    operation: 'gte' | 'lte' | 'gt' | 'lt',
  ): void {
    if (!hasOwnKey(rawValue, operation)) return
    const value = normalizeSqliteValue(rawValue[operation] ?? null)
    if (operation === 'gte') {
      operations.push(gte(column, value))
      return
    }
    if (operation === 'lte') {
      operations.push(lte(column, value))
      return
    }
    if (operation === 'gt') {
      operations.push(gt(column, value))
      return
    }

    operations.push(lt(column, value))
  }

  private addNotOperation(
    model: ModelName,
    field: string,
    operations: SQL[],
    column: AnySQLiteColumn,
    rawValue: DbColumnFilter,
  ): void {
    if (!hasOwnKey(rawValue, 'not')) return
    const notValue = rawValue.not
    if (notValue === null || notValue === undefined) {
      operations.push(isNotNull(column))
      return
    }
    if (isPlainObject(notValue)) {
      const nested = this.buildColumnCondition(model, field, column, notValue)
      if (nested !== undefined) operations.push(not(nested))
      return
    }

    operations.push(ne(column, normalizeSqliteValue(notValue)))
  }

  private buildOrder(model: ModelName, orderBy?: OrderByInput): SQL | undefined {
    if (orderBy === undefined) return undefined
    const orderEntries = Object.entries(orderBy)
    const orderEntry = orderEntries[0]
    if (orderEntry === undefined) return undefined
    const [field, direction] = orderEntry
    if (field === '') return undefined

    const column = getModelColumn(model, field)
    if (column === undefined) return undefined
    if (direction === 'asc') {
      return asc(column)
    }
    return desc(column)
  }

  private prepareData(model: ModelName, data: DbRow){
    const prepared: DbRow = {}
    for (const [field, value] of Object.entries(data)) {
      if (value === undefined) continue
      prepared[field] = this.toDbFieldValue(model, field, value)
    }
    return prepared
  }

  private applyCreateDefaults(model: ModelName, prepared: DbRow){
    const output = { ...prepared }
    applyModelCreateDefaults(model, output)
    applyTimestampCreateDefaults(model, output)
    return output
  }

  private applyUpdateDefaults(model: ModelName, prepared: DbRow){
    const output = { ...prepared }
    if (dateColumnsByModel[model].has('updatedAt') && output.updatedAt === undefined) {
      output.updatedAt = new Date().toISOString()
    }
    return { ...output }
  }

  private toDbFieldValue(model: ModelName, field: string, value: SqliteCellValue): SqliteCellValue {
    if (value === null) return null
    if (value instanceof Date) return value.toISOString()
    if (booleanColumnsByModel[model].has(field)) {
      return Boolean(value)
    }
    return value
  }

  private hydrateRow(model: ModelName, row: DbRow){
    const hydrated = { ...row }
    for (const [field, value] of Object.entries(hydrated)) {
      hydrated[field] = this.hydrateField(model, field, value)
    }
    return hydrated
  }

  private hydrateField(model: ModelName, field: string, value: SqliteCellValue | undefined): SqliteCellValue | undefined {
    if (value == null) return value

    if (dateColumnsByModel[model].has(field)) {
      return hydrateDateField(value)
    }

    if (booleanColumnsByModel[model].has(field)) {
      return hydrateBooleanField(value)
    }

    return value
  }

  private applySelect(row: DbRow, select: SelectInput){
    const selected: DbRow = {}
    for (const [field, enabled] of Object.entries(select)) {
      if (enabled) selected[field] = row[field]
    }
    return selected
  }

  private async applyInclude(
    _model: ModelName,
    row: DbRow,
    _include: IncludeInput,
  ): Promise<DbRow> { return { ...row } }
}
