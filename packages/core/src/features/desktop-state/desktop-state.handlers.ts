import { z } from 'zod'
import { customerReportDisplayText } from '../connectors/customer-reports'
import type { CountArgs, CreateArgs, DbRow, DeleteManyArgs, FindManyArgs, FindUniqueArgs, UpsertArgs } from '../desktop/desktop-database-client'
import type { JsonInputObject, JsonObject } from '../../shared/json'
import { isJsonInputObject } from '../../shared/json'
import { getLatestStep } from '../../shared/get-latest-step'
import {
  asIsoString,
  asNullableIsoString,
  asOptionalNonEmptyString,
  asOptionalString,
  asRecord as asObject,
  asString,
  safeJsonParse,
} from '../../shared/values'
import { logFilterConfigSchema, type LogFilterConfig } from '../runbooks'
import {
  normalizeRunbookActionType,
  normalizeRunbookIdleTimeout,
} from '../runbooks/desktop-runbook.types'
import { parseExecutionSnapshot } from '../runbooks/desktop-runbook-result.store'
import { isTerminalExecutionStatus } from '../runbooks/execution/reducer'
import { toStoredRunbookActionData } from '../runbooks/desktop-runbook.store'
import { sealLogin, withoutLogins, type RunbookSecretVault } from '../runbooks/runbook-secrets'

type RunbookExecutionRecord = NonNullable<ReturnType<typeof parseExecutionSnapshot>>
type DesktopStateRow = DbRow

interface DesktopStateCountTable {
  count(args: CountArgs): Promise<number>
}

interface DesktopStateFindManyTable {
  findMany(args: FindManyArgs): Promise<DesktopStateRow[]>
}

interface DesktopStateDeleteManyTable {
  deleteMany(args: DeleteManyArgs): Promise<{ count: number }>
}

interface DesktopStateCreateTable {
  create(args: CreateArgs): Promise<DesktopStateRow>
}

interface DesktopStateFindUniqueTable {
  findUnique(args: FindUniqueArgs): Promise<DesktopStateRow | null>
}

interface DesktopStateUpsertTable {
  upsert(args: UpsertArgs): Promise<DesktopStateRow>
}

type DesktopStateCollectionTable = DesktopStateDeleteManyTable & DesktopStateCreateTable & DesktopStateFindManyTable

export interface DesktopStateDatabase {
  secretVault?: RunbookSecretVault
  clearWindowStorage?(): Promise<void>
  legacyImportLedger: DesktopStateFindUniqueTable & DesktopStateUpsertTable
  incidentThread: DesktopStateFindManyTable
  runbook:
    & DesktopStateCountTable
    & DesktopStateDeleteManyTable
    & DesktopStateCreateTable
    & DesktopStateFindManyTable
    & DesktopStateUpsertTable
  runbookAction: DesktopStateCollectionTable
  investigationSession:
    & DesktopStateCountTable
    & DesktopStateDeleteManyTable
    & DesktopStateCreateTable
    & DesktopStateFindUniqueTable
    & DesktopStateFindManyTable
  investigationTraceEntry: DesktopStateCollectionTable
  investigationToolRun: DesktopStateCollectionTable
  investigationReport: DesktopStateCollectionTable
  $queryRawUnsafe<T = DbRow>(query: string): Promise<T[]>
  $executeRawUnsafe(query: string): Promise<null>
  $executeBatch(statements: BatchStatement[]): Promise<void>
  $transaction<T>(operation: () => Promise<T>): Promise<T>
  $queryRawInWorker<T = DbRow>(query: string, ...parameters: (string | number)[]): Promise<T[]>
}

type BatchStatement = { sql: string; parameters: (string | number | null)[] }

type ToolCallRecord = {
  toolCallId: string
  toolName: string
  state: "running" | "done" | "failed"
  input?: JsonInputObject
  output?: string
  error?: string
}

interface IncidentThreadRecord {
  id: string
  title: string
  createdAt: string
  prompt: string
  state: string
  sessionId?: string
  archived?: boolean
  archivedAt?: string
  lastMessagePreview?: string | null
  /** When main last saved the thread's messages or preview. */
  updatedAt: string
}

// Renderer chat messages are stored verbatim in "messageJson"; the summary
// columns are only read for rows written before that column existed.
export type IncidentChatMessage = JsonInputObject & { kind: 'user' | 'agent' }

interface RunbookActionRecord {
  id: string
  type: 'shell' | 'llm' | 'http' | 'external_source' | 'connector'
  title: string
  command?: string
  prompt?: string
  llmProviderKey?: 'groq' | 'kilocode' | 'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'claude_code' | 'codex' | 'opencode' | 'antigravity' | 'cursor'
  llmModel?: string
  url?: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  headers?: Array<{ key: string; value: string }>
  body?: string
  query?: string
  sourceId?: string
  connectorId?: string
  connectorActionId?: string
  connectorInput?: string
  connectorAuth?: string
  logFilter?: LogFilterConfig
  parameters?: Array<{
    id: string
    key: string
    label?: string
    description?: string
    defaultValue?: string
    required?: boolean
    secure?: boolean
  }>
}

type RunbookParameterRecord = NonNullable<RunbookActionRecord['parameters']>[number]

interface RunbookRecord {
  id: string
  title: string
  description: string
  idleTimeout?: number
  revisionNumber: number
  actions: RunbookActionRecord[]
  createdAt: string
  updatedAt: string
}

interface StoredRunResult {
  id: string
  executionId?: string
  incidentThreadId?: string
  runbookId: string
  runbookTitle: string
  runbookRevisionNumber?: number
  runbookContextJson?: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  startedAt: string
  completedAt?: string
  prompt: string
}

interface ToolStep {
  toolCallId: string
  toolName: string
  state: 'running' | 'done' | 'failed'
  output?: string
  error?: string
}

interface ResultTraceMemory {
  execution: RunbookExecutionRecord | null
  text: string
  toolSteps: ToolStep[]
  report: string
}

interface DesktopProductStateSnapshot {
  runbooks: RunbookRecord[]
  results: StoredRunResult[]
  resultTraces: Record<string, ResultTraceMemory>
}

type RunListEntry =
  & Omit<StoredRunResult, 'status'>
  & Pick<RunbookExecutionRecord, 'status'>
  & Partial<Pick<RunbookExecutionRecord, 'completionReason' | 'idleTimeoutMinutes' | 'triggerContext'>>
  & { stepCount?: number; completedStepCount?: number; latestStep?: Pick<RunbookExecutionRecord['steps'][number], 'order' | 'title' | 'status'> }

interface DesktopStartSnapshot {
  runbooks: RunbookRecord[]
  results: RunListEntry[]
  resultTraces: Record<string, Pick<ResultTraceMemory, 'execution'>>
  windowStorage?: JsonObject
}

interface DesktopStatePayload extends Partial<DesktopProductStateSnapshot> {
  windowStorage?: JsonObject
  investigations?: unknown[]
  investigationTraces?: JsonObject
}

const PHASE1_IMPORT_KEY = 'phase1.localstorage.bootstrap'
const WINDOW_STORAGE_KEY = 'window-storage'
const WINDOW_STORAGE_EMPTIED = 'bitsentry.windowStorageEmptied'
const RUN_LIST_KEY = 'run-list-v2'
const RUN_LIST_BATCH = 50
const savedRunSchema = z.object({
  id: z.string().min(1),
  runbookId: z.string(),
  runbookTitle: z.string(),
  status: z.string(),
  startedAt: z.string(),
  executionId: z.string().optional(),
  incidentThreadId: z.string().optional(),
  completedAt: z.string().optional(),
  stepCount: z.number().optional(),
  completedStepCount: z.number().optional(),
  latestStep: z.object({ order: z.number(), title: z.string(), status: z.string() }).optional(),
})
const savedRunListSchema = z.array(z.object({
  updatedAt: z.string(),
  run: z.custom<RunListEntry>((run) => savedRunSchema.safeParse(run).success),
})).catch([])

function parseTimestamp(value: unknown): number | undefined {
  if (value instanceof Date) return value.getTime()
  if (typeof value !== 'string') return undefined

  const timestamp = Date.parse(value)
  return Number.isNaN(timestamp) ? undefined : timestamp
}

function isAtLeastAsRecent(existing: unknown, incoming: unknown): boolean {
  const existingTimestamp = parseTimestamp(existing)
  const incomingTimestamp = parseTimestamp(incoming)
  return existingTimestamp !== undefined && incomingTimestamp !== undefined
    && existingTimestamp >= incomingTimestamp
}

function asOptionalRecord(value: unknown): JsonInputObject | undefined {
  return isJsonInputObject(value) ? value : undefined
}

function normalizeToolCall(value: unknown): ToolCallRecord | null {
  const item = asObject(value)
  const toolCallId = asString(item.toolCallId)
  const toolName = asString(item.toolName)
  const state = asString(item.state) as ToolCallRecord['state']
  if (toolCallId.length === 0 || toolName.length === 0) return null

  const record: ToolCallRecord = {
    toolCallId,
    toolName,
    state,
  }
  const input = asOptionalRecord(item.input)
  if (input !== undefined) {
    record.input = input
  }
  const output = asOptionalString(item.output)
  if (output !== undefined) {
    record.output = output
  }
  const error = asOptionalString(item.error)
  if (error !== undefined) {
    record.error = error
  }

  return record
}

function dedupeToolCalls(value: unknown): ToolCallRecord[] {
  if (!Array.isArray(value)) return []

  const deduped = new Map<string, ToolCallRecord>()

  for (const toolCall of value) {
    const normalized = normalizeToolCall(toolCall)
    if (normalized === null) continue

    deduped.set(normalized.toolCallId, normalized)
  }

  return [...deduped.values()]
}

function normalizeRunbookHeaders(value: unknown): Array<{ key: string; value: string }> | undefined {
  if (!Array.isArray(value)) return undefined

  const headers: Array<{ key: string; value: string }> = []
  for (const item of value) {
    const header = asObject(item)
    const key = asString(header.key).trim()
    if (key.length === 0) continue

    headers.push({
      key,
      value: asString(header.value),
    })
  }

  return headers.length > 0 ? headers : undefined
}

function normalizeRunbookParameter(raw: unknown): RunbookParameterRecord | null {
  const parameter = asObject(raw)
  const key = asString(parameter.key).trim()
  if (key.length === 0) return null

  let label = asString(parameter.label, key).trim()
  if (label.length === 0) {
    label = key
  }
  const secure = parameter.secure === true
  const normalized: RunbookParameterRecord = {
    id: asString(parameter.id, key),
    key,
    label,
  }
    if (typeof parameter.description === 'string') {
    normalized.description = parameter.description
    }
    if (typeof parameter.defaultValue === 'string' && !secure) {
    normalized.defaultValue = parameter.defaultValue
    }
    if (typeof parameter.required === 'boolean') {
    normalized.required = parameter.required
    }
    if (secure) {
    normalized.secure = true
  }

  return normalized
}

function normalizeRunbookParameters(
  value: unknown,
): RunbookActionRecord['parameters'] | undefined {
  if (!Array.isArray(value)) return undefined

  const parameters: RunbookParameterRecord[] = []
  for (const item of value) {
    const parameter = normalizeRunbookParameter(item)
    if (parameter !== null) {
      parameters.push(parameter)
    }
  }

  return parameters.length > 0 ? parameters : undefined
}

function normalizeRunbookLogFilter(value: unknown): RunbookActionRecord['logFilter'] | undefined {
  // Most steps have none, and a failed parse is slow.
  if (value === undefined || value === null) return undefined
  return logFilterConfigSchema.safeParse(typeof value === 'string' ? safeJsonParse<unknown>(value, undefined) : value).data
}

/** The thread columns a saveThread patch sets, keyed by column name. */
function incidentThreadPatchColumns(patch: JsonObject, now: string): Map<string, string | null> {
  const has = (key: string) => Object.hasOwn(patch, key)
  const columns = new Map<string, string | null>()
  if (has('title')) columns.set('title', asString(patch.title, 'New Incident'))
  if (has('prompt')) columns.set('prompt', asString(patch.prompt))
  if (has('state')) columns.set('state', asString(patch.state, 'IDLE'))
  if (has('sessionId')) columns.set('sessionId', asOptionalNonEmptyString(patch.sessionId) ?? null)
  if (has('createdAt')) columns.set('createdAt', asIsoString(patch.createdAt))
  if (has('archivedAt') || has('archived')) {
    const archivedAt = asNullableIsoString(patch.archivedAt)
    const archived = has('archivedAt') ? archivedAt != null : patch.archived === true
    columns.set('archivedAt', archived ? (archivedAt ?? now) : null)
  }
  if (has('lastMessagePreview')) {
    columns.set('lastMessagePreview', normalizePreviewText(asOptionalString(patch.lastMessagePreview)))
  }
  return columns
}

/**
 * The ON CONFLICT assignment for one patched column. createdAt is set on insert
 * only; archiving keeps the first archive time; a missing preview keeps the
 * stored one.
 */
function incidentThreadColumnUpdate(column: string): string[] {
  if (column === 'createdAt') return []
  if (column === 'archivedAt') {
    return ['"archivedAt"=CASE WHEN excluded."archivedAt" IS NULL THEN NULL ELSE COALESCE("IncidentThread"."archivedAt", excluded."archivedAt") END']
  }
  if (column === 'lastMessagePreview') {
    return ['"lastMessagePreview"=COALESCE(excluded."lastMessagePreview", "IncidentThread"."lastMessagePreview")']
  }
  return [`"${column}"=excluded."${column}"`]
}

function latestIterationText(value: JsonInputObject): string {
  if (!Array.isArray(value.iterations)) return ''

  const latestIteration = asObject(value.iterations[value.iterations.length - 1])
  return asString(latestIteration.text)
}

function normalizeChatMessage(raw: unknown): IncidentChatMessage | null {
  const value = asObject(raw)
  if (value.kind === 'user' || value.kind === 'agent') return value as IncidentChatMessage
  return null
}

function normalizePreviewText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const normalized = customerReportDisplayText(value).replace(/\s+/g, ' ').trim()
  return normalized.length > 0 ? normalized : null
}

function getIncidentPreviewFromMessages(messages: IncidentChatMessage[]): string | null {
  let lastMessage: IncidentChatMessage | undefined
  if (messages.length > 0) {
    lastMessage = messages[messages.length - 1]
  }
  if (lastMessage === undefined) return null
  if (lastMessage.kind === 'user') {
    return normalizePreviewText(asString(lastMessage.text))
  }

  return normalizePreviewText(
    asString(lastMessage.finalText) || latestIterationText(lastMessage) || asString(lastMessage.streamText),
  )
}

function serializeIncidentMessage(message: IncidentChatMessage): string {
  return withoutLogins(JSON.stringify(message))
}

function normalizeRevisionNumber(value: unknown): number {
  const revisionNumber = Number(value)
  if (Number.isFinite(revisionNumber)) {
    return Math.max(1, revisionNumber)
  }

  return 1
}

function normalizeRunbookAction(raw: unknown): RunbookActionRecord | null {
  const item = asObject(raw)
  const actionId = asString(item.id)
  const type = normalizeRunbookActionType(item.type) as RunbookActionRecord['type']
  if (actionId.length === 0) return null

  const action: RunbookActionRecord = {
    id: actionId,
    type,
    title: asString(item.title),
    command: asOptionalString(item.command),
    prompt: asOptionalString(item.prompt),
    llmProviderKey: asOptionalString(item.llmProviderKey) as RunbookActionRecord['llmProviderKey'],
    llmModel: asOptionalString(item.llmModel),
    url: asOptionalString(item.url),
    method: asOptionalString(item.method) as RunbookActionRecord['method'],
    headers: normalizeRunbookHeaders(item.headers),
    body: asOptionalString(item.body),
    query: asOptionalString(item.query),
    sourceId: asOptionalString(item.sourceId),
    logFilter: normalizeRunbookLogFilter(item.logFilter),
    parameters: normalizeRunbookParameters(item.parameters),
  }
  if (type === 'connector') {
    action.connectorId = asOptionalString(item.connectorId)
    action.connectorActionId = asOptionalString(item.connectorActionId)
    action.connectorInput = asOptionalString(item.connectorInput)
    action.connectorAuth = asOptionalString(item.connectorAuth)
  }

  return action
}

function normalizeRunbook(raw: unknown): RunbookRecord | null {
  const value = asObject(raw)
  const id = asString(value.id)
  if (id.length === 0) return null

  const actions: RunbookActionRecord[] = []
  if (Array.isArray(value.actions)) {
    for (const rawAction of value.actions) {
      const action = normalizeRunbookAction(rawAction)
      if (action !== null) {
        actions.push(action)
      }
    }
  }

  return {
    id,
    title: asString(value.title, 'New Runbook'),
    description: asString(value.description),
    idleTimeout: normalizeRunbookIdleTimeout(value.idleTimeout),
    revisionNumber: normalizeRevisionNumber(value.revisionNumber),
    actions,
    createdAt: asIsoString(value.createdAt),
    updatedAt: asIsoString(value.updatedAt),
  }
}

function normalizeResult(raw: unknown): StoredRunResult | null {
  const value = asObject(raw)
  const id = asString(value.id)
  if (id.length === 0) return null

  let runbookRevisionNumber: number | undefined
  if (value.runbookRevisionNumber != null && Number.isFinite(Number(value.runbookRevisionNumber))) {
    runbookRevisionNumber = Math.max(1, Number(value.runbookRevisionNumber))
  }

  return {
    id,
    executionId: asOptionalString(value.executionId),
    incidentThreadId: asOptionalString(value.incidentThreadId),
    runbookId: asString(value.runbookId),
    runbookTitle: asString(value.runbookTitle, 'Runbook'),
    runbookRevisionNumber,
    runbookContextJson: asOptionalString(value.runbookContextJson),
    status: asString(value.status, 'failed') as StoredRunResult['status'],
    startedAt: asIsoString(value.startedAt),
    completedAt: asNullableIsoString(value.completedAt),
    prompt: asString(value.prompt),
  }
}

function normalizeResultTraces(
  value: unknown,
) {
  const input = asObject(value)
  const output: Record<string, ResultTraceMemory> = {}

  for (const [key, rawTrace] of Object.entries(input)) {
    const trace = asObject(rawTrace)
    const execution = normalizeTraceExecution(trace.execution)
    const toolSteps = normalizeToolSteps(trace.toolSteps)

    output[key] = {
      execution,
      text: asString(trace.text),
      toolSteps,
      report: asString(trace.report),
    }
  }

  return output
}

function normalizeTraceExecution(value: unknown): RunbookExecutionRecord | null {
  if (value !== null && typeof value === 'object') {
    return value as RunbookExecutionRecord
  }

  return null
}

function normalizeToolStep(value: unknown): ToolStep | null {
  const item = asObject(value)
  const toolCallId = asString(item.toolCallId)
  const toolName = asString(item.toolName)
  const state = asString(item.state) as ToolStep['state']
  if (toolCallId.length === 0 || toolName.length === 0) return null

  const step: ToolStep = {
    toolCallId,
    toolName,
    state,
  }
  const output = asOptionalString(item.output)
  if (output !== undefined) {
    step.output = output
  }
  const error = asOptionalString(item.error)
  if (error !== undefined) {
    step.error = error
  }

  return step
}

function normalizeToolSteps(value: unknown): ToolStep[] {
  if (!Array.isArray(value)) return []

  const toolSteps: ToolStep[] = []
  for (const item of value) {
    const step = normalizeToolStep(item)
    if (step !== null) {
      toolSteps.push(step)
    }
  }

  return toolSteps
}

function emptyTrace(): ResultTraceMemory {
  return { execution: null, text: '', toolSteps: [], report: '' }
}

function payloadResults(payload: DesktopStatePayload): unknown[] {
  if (Array.isArray(payload.results)) return payload.results
  if (Array.isArray(payload.investigations)) return payload.investigations
  return []
}

function payloadResultTraces(payload: DesktopStatePayload): DesktopStatePayload["resultTraces"] | DesktopStatePayload["investigationTraces"] {
  if (payload.resultTraces !== undefined && typeof payload.resultTraces === 'object') return payload.resultTraces
  if (payload.investigationTraces !== undefined && typeof payload.investigationTraces === 'object') {
    return payload.investigationTraces
  }
  return {}
}

function normalizeRunbooksList(value: unknown): RunbookRecord[] {
  if (!Array.isArray(value)) return []

  const runbooks: RunbookRecord[] = []
  for (const item of value) {
    const runbook = normalizeRunbook(item)
    if (runbook !== null) {
      runbooks.push(runbook)
    }
  }

  return runbooks
}

function normalizeResultsList(value: unknown[]): StoredRunResult[] {
  const results: StoredRunResult[] = []
  for (const item of value) {
    const result = normalizeResult(item)
    if (result !== null) {
      results.push(result)
    }
  }

  return results
}

function hasImportPayload(
  runbooks: RunbookRecord[],
  results: StoredRunResult[],
  resultTraces: Record<string, ResultTraceMemory>,
): boolean {
  return runbooks.length > 0 || hasResultPayload(results, resultTraces)
}

function hasResultPayload(
  results: StoredRunResult[],
  resultTraces: Record<string, ResultTraceMemory>,
): boolean {
  return results.length > 0 || Object.keys(resultTraces).length > 0
}

// Messages keep the id they were created with; older rows fall back to the row
// id, or to threadId + sortOrder, so renderer reconciliation has a stable key.
function normalizeIncidentMessageRow(rawMessage: unknown): IncidentChatMessage {
  const message = asObject(rawMessage)
  const id = asString(message.id) || `${asString(message.threadId)}:${String(message.sortOrder)}`
  const stored = normalizeChatMessage(safeJsonParse<unknown>(message.messageJson, null))
  if (stored !== null) return typeof stored.id === 'string' && stored.id.length > 0 ? stored : { ...stored, id }
  if (asString(message.kind) === 'user') {
    return {
      id,
      kind: 'user',
      text: asString(message.text),
    }
  }

  return {
    id,
    kind: 'agent',
    streamText: asString(message.streamText),
    toolCalls: dedupeToolCalls(safeJsonParse(message.toolCallsJson, [])),
    finalText: nullableString(message.finalText),
    status: asString(message.status, 'thinking'),
    errorMsg: asOptionalString(message.errorMsg),
  }
}

function nullableString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null
  }

  return asString(value)
}

function addRunbookAction(
  actionsByRunbookId: Map<string, RunbookActionRecord[]>,
  rawAction: unknown,
): void {
  const action = asObject(rawAction)
  const runbookId = asString(action.runbookId)
  if (runbookId.length === 0) return

  const list = actionsByRunbookId.get(runbookId) ?? []
  const isConnector = normalizeRunbookActionType(action.type) === 'connector'
  const runbookAction = normalizeRunbookAction({
    ...action,
    headers: safeJsonParse(action.headersJson, []),
    logFilter: action.logFilterJson,
    parameters: safeJsonParse(action.parametersJson, []),
    ...(isConnector && {
      connectorId: action.sourceId, connectorActionId: action.query, connectorInput: action.body, connectorAuth: action.url,
      sourceId: undefined, query: undefined, body: undefined, url: undefined,
    }),
  })
  if (runbookAction === null) return
  list.push(runbookAction)
  actionsByRunbookId.set(runbookId, list)
}

function normalizeIncidentRow(rawIncident: unknown): IncidentThreadRecord {
  const incident = asObject(rawIncident)
  const id = asString(incident.id)
  const prompt = asString(incident.prompt)
  return {
    id,
    title: asString(incident.title, 'New Incident'),
    createdAt: asIsoString(incident.createdAt),
    prompt,
    state: asString(incident.state, 'IDLE'),
    sessionId: asOptionalNonEmptyString(incident.sessionId),
    archived: incident.archivedAt != null,
    archivedAt: asNullableIsoString(incident.archivedAt),
    lastMessagePreview: normalizePreviewText(asOptionalString(incident.lastMessagePreview)) ?? normalizePreviewText(prompt),
    updatedAt: asIsoString(incident.updatedAt),
  }
}

/** Reads a run's row as the run list shows it. The run's snapshot, when it has one, knows its status and steps best. */
function toRunListEntry(row: DesktopStateRow): RunListEntry | null {
  const result = normalizeResult({ ...row, runbookContextJson: undefined, prompt: undefined })
  const execution = parseExecutionSnapshot(asString(row.executionSnapshotJson))
  if (result === null || execution === null) return result
  const { status, completedAt, completionReason, idleTimeoutMinutes, triggerContext, steps } = execution
  const completedStepCount = steps.filter((step) => step.status === 'completed').length
  const latest = getLatestStep(steps)
  const latestStep = latest && { order: latest.order, title: latest.title, status: latest.status }
  return { ...result, status, completedAt, completionReason, idleTimeoutMinutes, triggerContext, stepCount: steps.length, completedStepCount, latestStep }
}

class DesktopStateStore {
  constructor(private readonly db: DesktopStateDatabase) {}

  async bootstrap(payload: DesktopStatePayload): Promise<DesktopStartSnapshot> {
    const runbooks = normalizeRunbooksList(payload.runbooks)
    const results = normalizeResultsList(payloadResults(payload))
    const resultTraces = normalizeResultTraces(payloadResultTraces(payload))

    const importLedger = await this.db.legacyImportLedger.findUnique({
      where: { key: PHASE1_IMPORT_KEY },
    })

    if (importLedger === null) {
      await this.bootstrapFirstImport(runbooks, results, resultTraces)
    } else {
      await this.bootstrapExistingState(runbooks, results, resultTraces)
    }

    return { ...await this.readSnapshot(), windowStorage: await this.emptyWindowStorage(asObject(payload.windowStorage)) }
  }

  /**
   * The browser keeps old text in its storage files, also after it is replaced. So the files are emptied once, after the
   * logins in them were sealed. The window's other settings wait in the database, so that a crash does not lose them.
   */
  private async emptyWindowStorage(settings: JsonObject): Promise<JsonObject | undefined> {
    if (this.db.clearWindowStorage === undefined) return undefined
    const where = { key: WINDOW_STORAGE_KEY }
    const waiting = await this.db.legacyImportLedger.findUnique({ where })
    if (settings[WINDOW_STORAGE_EMPTIED] !== undefined) {
      if (waiting !== null) await this.db.$executeRawUnsafe(`DELETE FROM "LegacyImportLedger" WHERE "key" = '${WINDOW_STORAGE_KEY}'`)
      return undefined
    }
    // After a crash the window starts with its defaults, so the settings that wait here win.
    const kept = { ...settings, ...safeJsonParse<JsonObject>(waiting?.payloadJson, {}) }
    const row = { ...where, importedAt: new Date().toISOString(), payloadJson: JSON.stringify(kept) }
    await this.db.legacyImportLedger.upsert({ where, update: row, create: row })
    await this.db.clearWindowStorage()
    return { ...kept, [WINDOW_STORAGE_EMPTIED]: '1' }
  }

  private async bootstrapFirstImport(
    runbooks: RunbookRecord[],
    results: StoredRunResult[],
    resultTraces: Record<string, ResultTraceMemory>,
  ): Promise<void> {
    if (hasImportPayload(runbooks, results, resultTraces)) {
      await this.replaceRunbooksForLegacyImport(runbooks)
      const existingInvestigationCount = await this.db.investigationSession.count({})
      if (existingInvestigationCount === 0 && hasResultPayload(results, resultTraces)) {
        await this.replaceResults(results, resultTraces)
      }
    }

    await this.recordLegacyImport(runbooks, results)
  }

  private async bootstrapExistingState(
    runbooks: RunbookRecord[],
    results: StoredRunResult[],
    resultTraces: Record<string, ResultTraceMemory>,
  ): Promise<void> {
    const [existingRunbookCount, existingInvestigationCount] =
      await Promise.all([
        this.db.runbook.count({}),
        this.db.investigationSession.count({}),
      ])

    if (existingRunbookCount === 0 && runbooks.length > 0) {
      await this.replaceRunbooksForLegacyImport(runbooks)
    }

    if (existingInvestigationCount === 0 && hasResultPayload(results, resultTraces)) {
      await this.replaceResults(results, resultTraces)
    }
  }

  private async recordLegacyImport(
    runbooks: RunbookRecord[],
    results: StoredRunResult[],
  ): Promise<void> {
    const payloadJson = JSON.stringify({
      runbooks: runbooks.length,
      results: results.length,
    })
    const importedAt = new Date().toISOString()
    await this.db.legacyImportLedger.upsert({
      where: { key: PHASE1_IMPORT_KEY },
      update: {
        importedAt,
        payloadJson,
      },
      create: {
        key: PHASE1_IMPORT_KEY,
        importedAt,
        payloadJson,
      },
    })
  }

  /** Incident threads without their messages, newest first. */
  async listIncidentThreads(): Promise<IncidentThreadRecord[]> {
    const rows = await this.db.incidentThread.findMany({
      where: { deletedAt: null },
      orderBy: { createdAt: 'desc' },
    })
    return rows.map((row) => normalizeIncidentRow(row))
  }

  /**
   * Patches one thread's metadata with the fields present in `raw`, so a stale
   * caller cannot overwrite fields it did not change. A missing row is created
   * with defaults. Messages are left alone. "updatedAt" moves only with the
   * preview, so a renderer can tell whether main's preview is newer than its own.
   */
  async saveThread(raw: unknown): Promise<{ ok: true }> {
    const patch = asObject(raw)
    const id = asString(patch.id)
    if (id.length === 0) throw new Error('Incident thread id is required')
    const now = new Date().toISOString()
    const present = incidentThreadPatchColumns(patch, now)
    const row = {
      title: 'New Incident', prompt: '', state: 'IDLE', sessionId: null, createdAt: now,
      archivedAt: null, lastMessagePreview: null, ...Object.fromEntries(present),
    }
    const updates = [
      ...(present.has('lastMessagePreview') ? ['"updatedAt"=excluded."updatedAt"'] : []),
      ...[...present.keys()].flatMap(incidentThreadColumnUpdate),
    ]
    const onConflict = updates.length > 0 ? `DO UPDATE SET ${updates.join(',')}` : 'DO NOTHING'
    await this.db.$executeBatch([{
      sql: `INSERT INTO "IncidentThread" ("id","title","prompt","state","sessionId","createdAt","updatedAt","archivedAt","lastMessagePreview")
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT("id") ${onConflict}`,
      parameters: [id, row.title, row.prompt, row.state, row.sessionId, row.createdAt, now, row.archivedAt, row.lastMessagePreview],
    }])
    return { ok: true }
  }

  async syncRunbooks(payload: DesktopStatePayload): Promise<{ ok: true; count: number }> {
    const runbooks = normalizeRunbooksList(payload.runbooks)
    await this.mergeRunbooksFromRenderer(runbooks)
    return { ok: true, count: runbooks.length }
  }

  async syncResults(payload: DesktopStatePayload): Promise<{ ok: true; count: number }> {
    const results = normalizeResultsList(payloadResults(payload))
    const resultTraces = normalizeResultTraces(payloadResultTraces(payload))
    await this.importMissingResults(results, resultTraces)
    return { ok: true, count: results.length }
  }

  private async importMissingResults(
    results: StoredRunResult[],
    resultTraces: Record<string, ResultTraceMemory>,
  ): Promise<void> {
    if (results.length === 0) return
    const existingRows = await this.db.investigationSession.findMany({
      where: { id: { in: results.map((result) => result.id) } },
    })
    const existingIds = new Set(existingRows.map((row) => row.id))
    for (const result of results) {
      if (existingIds.has(result.id)) continue

      const trace = resultTraces[result.id] ?? emptyTrace()
      await this.replaceResult(result, trace, false)
    }
  }

  /**
   * Legacy localStorage bootstrap is the sole caller allowed to replace the
   * entire runbook collection. Periodic renderer synchronization must merge
   * so a stale snapshot cannot erase main-process writes.
   */
  private async replaceRunbooksForLegacyImport(runbooks: RunbookRecord[]): Promise<void> {
    const sealed = await Promise.all(runbooks.map((runbook) => this.withSealedLogins(runbook)))
    await this.db.$transaction(async () => {
      await this.db.runbookAction.deleteMany({})
      await this.db.runbook.deleteMany({})

      for (const runbook of sealed) {
        await this.replaceRunbook(runbook)
      }
    })
  }

  private async withSealedLogins(runbook: RunbookRecord): Promise<RunbookRecord> {
    return {
      ...runbook,
      actions: await Promise.all(runbook.actions.map(async (action) => ({
        ...action,
        connectorAuth: await sealLogin(this.db.secretVault, action.connectorAuth),
      }))),
    }
  }

  private async mergeRunbooksFromRenderer(runbooks: RunbookRecord[]): Promise<void> {
    if (runbooks.length === 0) return

    const existingRows = await this.db.runbook.findMany({
      select: { id: true, updatedAt: true, deletedAt: true },
    })
    const existingById = new Map<string, DesktopStateRow>()
    for (const row of existingRows) {
      const id = asString(row.id)
      if (id.length > 0) existingById.set(id, row)
    }

    for (const runbook of runbooks) {
      const existingRunbook = existingById.get(runbook.id)

      // Explicit deletion creates a tombstone. A stale renderer snapshot must
      // never recreate that row, even if it is newer than the deletion.
      if (existingRunbook?.deletedAt != null) {
        continue
      }

      if (existingRunbook !== undefined && isAtLeastAsRecent(
        existingRunbook.updatedAt,
        runbook.updatedAt,
      )) {
        continue
      }

      const sealed = await this.withSealedLogins(runbook)
      await this.db.$transaction(() => this.replaceRunbook(sealed))
      existingById.set(runbook.id, { updatedAt: runbook.updatedAt })
    }
  }

  /** Run this in a transaction: a failure halfway would leave a runbook without some of its steps. */
  private async replaceRunbook(runbook: RunbookRecord): Promise<void> {
    const data = {
      id: runbook.id,
      title: runbook.title,
      description: runbook.description,
      idleTimeout: runbook.idleTimeout ?? null,
      revisionNumber: runbook.revisionNumber,
      createdAt: runbook.createdAt,
      updatedAt: runbook.updatedAt,
    }
    await this.db.runbook.upsert({ where: { id: runbook.id }, update: data, create: data })
    await this.db.runbookAction.deleteMany({ where: { runbookId: runbook.id } })
    for (const [index, action] of runbook.actions.entries()) {
      await this.db.runbookAction.create({
        data: {
          ...toStoredRunbookActionData(action, runbook.updatedAt),
          id: action.id,
          runbookId: runbook.id,
          sortOrder: index,
          createdAt: runbook.updatedAt,
        },
      })
    }
  }

  private async replaceResults(
    results: StoredRunResult[],
    resultTraces: Record<string, ResultTraceMemory>,
  ): Promise<void> {
    // The renderer mirror is a cache of what the UI has seen, never the
    // source of truth for a run. Execution-backed rows are owned by the
    // execution service, so this sync must not delete them or overwrite the
    // columns it maintains (status, completedAt, executionSnapshotJson).
    const existingRows = await this.db.investigationSession.findMany({
      select: { id: true, executionId: true },
    })
    const ownedByExecution = new Set<string>()
    for (const row of existingRows) {
      const id = asString(row.id)
      if (id.length > 0 && asString(row.executionId).length > 0) {
        ownedByExecution.add(id)
      }
    }

    for (const result of results) {
      const trace = resultTraces[result.id] ?? emptyTrace()
      await this.replaceResult(result, trace, ownedByExecution.has(result.id))
    }
  }

  private async replaceResult(
    result: StoredRunResult,
    trace: ResultTraceMemory,
    executionOwned: boolean,
  ): Promise<void> {
    if (executionOwned) {
      // Row already exists and belongs to a real execution. Leave it and its
      // children untouched; the execution service keeps them current.
      return
    }

    await this.db.investigationSession.deleteMany({ where: { id: result.id } })
    await this.db.investigationToolRun.deleteMany({
      where: { investigationSessionId: result.id },
    })
    await this.db.investigationTraceEntry.deleteMany({
      where: { investigationSessionId: result.id },
    })
    await this.db.investigationReport.deleteMany({
      where: { investigationSessionId: result.id },
    })

    await this.db.investigationSession.create({
      data: {
        id: result.id,
        runbookId: result.runbookId,
        runbookVersionId: null,
        runbookTitle: result.runbookTitle,
        runbookRevisionNumber: result.runbookRevisionNumber ?? null,
        runbookContextJson: result.runbookContextJson === undefined ? null : withoutLogins(result.runbookContextJson),
        executionId: result.executionId ?? null,
        incidentThreadId: result.incidentThreadId ?? null,
        executionSnapshotJson: trace.execution === null ? null : JSON.stringify(trace.execution),
        status: result.status,
        startedAt: result.startedAt,
        completedAt: result.completedAt ?? null,
        prompt: result.prompt,
        createdAt: result.startedAt,
        updatedAt: result.completedAt ?? result.startedAt,
      },
    })

    await this.replaceResultTrace(result, trace)
    await this.replaceResultReport(result, trace)
    await this.replaceResultToolRuns(result, trace)
  }

  private async replaceResultTrace(result: StoredRunResult, trace: ResultTraceMemory): Promise<void> {
    await this.db.investigationTraceEntry.create({
      data: {
        id: `${result.id}:trace`,
        investigationSessionId: result.id,
        content: trace.text,
        createdAt: result.startedAt,
        updatedAt: result.completedAt ?? result.startedAt,
      },
    })
  }

  private async replaceResultReport(result: StoredRunResult, trace: ResultTraceMemory): Promise<void> {
    if (trace.report.length === 0) return

    await this.db.investigationReport.create({
      data: {
        id: `${result.id}:report`,
        investigationSessionId: result.id,
        content: trace.report,
        createdAt: result.startedAt,
        updatedAt: result.completedAt ?? result.startedAt,
      },
    })
  }

  private async replaceResultToolRuns(result: StoredRunResult, trace: ResultTraceMemory): Promise<void> {
    for (let index = 0; index < trace.toolSteps.length; index += 1) {
      const step = trace.toolSteps[index]
      await this.db.investigationToolRun.create({
        data: {
          id: `${result.id}:tool:${String(index)}`,
          investigationSessionId: result.id,
          sortOrder: index,
          toolCallId: step.toolCallId,
          toolName: step.toolName,
          state: step.state,
          output: step.output ?? null,
          error: step.error ?? null,
          createdAt: result.startedAt,
          updatedAt: result.completedAt ?? result.startedAt,
        },
      })
    }
  }

  private async readSnapshot(): Promise<DesktopStartSnapshot> {
    const [runbooks, runbookActions, results] =
      await Promise.all([
        this.db.runbook.findMany({
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
        }),
        this.db.runbookAction.findMany({ orderBy: { sortOrder: 'asc' } }),
        this.readRunList(),
      ])

    const runbookActionsByRunbookId = new Map<string, RunbookActionRecord[]>()
    for (const rawAction of runbookActions) {
      addRunbookAction(runbookActionsByRunbookId, rawAction)
    }

    return {
      runbooks: normalizeRunbooksList(runbooks).map((runbook) => ({ ...runbook, actions: runbookActionsByRunbookId.get(runbook.id) ?? [] })),
      results,
      resultTraces: await this.readUnaddressableTraces(results),
    }
  }

  /**
   * All runs without their transcripts, newest first. Only an unfinished run, or a row that changed since the last start,
   * is read in full, because a transcript can be megabytes. The rest comes from the list that the last start saved. No
   * list is saved until the logins in the history are sealed, so that it cannot keep a copy of one.
   */
  private async readRunList(): Promise<RunListEntry[]> {
    const rows = await this.db.$queryRawUnsafe<{ id: string; updatedAt: string }>(
      'SELECT "id", "updatedAt" FROM "InvestigationSession" ORDER BY "startedAt" DESC, rowid',
    )
    const where = { key: RUN_LIST_KEY }
    const saved = await this.db.legacyImportLedger.findUnique({ where })
    const known = new Map(savedRunListSchema.parse(safeJsonParse(saved?.payloadJson, [])).map((entry) => [entry.run.id, entry]))
    const isCurrent = ({ id, updatedAt }: { id: string; updatedAt: string }) => {
      const entry = known.get(id)
      return entry?.updatedAt === updatedAt && isTerminalExecutionStatus(entry.run.status)
    }
    const changed = new Map(rows.filter((row) => !isCurrent(row)).map(({ id, updatedAt }) => [id, updatedAt]))
    for await (const row of this.readRuns([...changed.keys()])) {
      const run = toRunListEntry(row)
      if (run !== null) known.set(run.id, { updatedAt: changed.get(run.id) ?? '', run })
    }
    const list = rows.flatMap(({ id }) => known.get(id) ?? [])
    const loginsAreSealed = this.db.clearWindowStorage !== undefined
    if (loginsAreSealed && (changed.size > 0 || list.length < known.size)) {
      const row = { ...where, importedAt: new Date().toISOString(), payloadJson: JSON.stringify(list) }
      try {
        await this.db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "InvestigationSession_run_list_idx" ON "InvestigationSession"("startedAt" DESC, "id", "updatedAt")')
        await this.db.legacyImportLedger.upsert({ where, update: row, create: row })
      } catch (error) {
        console.warn('[desktop-state] run list not saved, so the next start reads these runs again:', error)
      }
    }
    return list.map(({ run }) => run)
  }

  private async *readRuns(ids: string[]): AsyncGenerator<DesktopStateRow> {
    for (let start = 0; start < ids.length; start += RUN_LIST_BATCH) {
      yield* await this.db.investigationSession.findMany({ where: { id: { in: ids.slice(start, start + RUN_LIST_BATCH) } } })
    }
  }

  /** The window asks for a transcript by execution id. Old imported runs can lack a usable one, so theirs are sent along. */
  private async readUnaddressableTraces(runs: RunListEntry[]): Promise<DesktopStartSnapshot['resultTraces']> {
    const ids = runs.filter((run) => !z.uuidv4().safeParse(run.executionId).success).map((run) => run.id)
    const traces: DesktopStartSnapshot['resultTraces'] = {}
    for await (const row of this.readRuns(ids)) traces[asString(row.id)] = { execution: parseExecutionSnapshot(asString(row.executionSnapshotJson)) }
    return traces
  }
}

// The summary columns repeat messageJson; read them only for rows written before it existed.
const INCIDENT_MESSAGE_ROW_SQL = `SELECT "id","threadId","sortOrder","kind","messageJson",
  ${['text', 'streamText', 'toolCallsJson', 'finalText', 'status', 'errorMsg'].map((column) => `CASE WHEN "messageJson" IS NULL THEN "${column}" END AS "${column}"`).join(',')}
  FROM "IncidentMessage" WHERE "threadId" = ?`

/** Loads one incident thread's persisted chat messages in display order. */
export async function loadIncidentThreadMessages(
  db: Pick<DesktopStateDatabase, '$queryRawInWorker'>,
  threadId: string,
): Promise<IncidentChatMessage[]> {
  const rows = await db.$queryRawInWorker(`${INCIDENT_MESSAGE_ROW_SQL} ORDER BY "sortOrder" ASC`, threadId)
  return rows.map((row) => normalizeIncidentMessageRow(row))
}

// Like T3 Code's recent-history window: a page stops at this many rows or about 1 MiB of stored JSON, whichever comes first.
const INCIDENT_MESSAGE_PAGE_ROWS = 200
const INCIDENT_MESSAGE_PAGE_BYTES = 1024 * 1024
const MESSAGE_BYTES_SQL = 'length(CAST("messageJson" AS BLOB))'

/** A thread's newest messages before `before` (a sortOrder), in display order; `before` is the cursor for the next older page, or null at the start. */
async function loadIncidentThreadMessagePage(
  db: Pick<DesktopStateDatabase, '$queryRawInWorker'>,
  threadId: string,
  before?: number,
): Promise<{ messages: IncidentChatMessage[]; before: number | null }> {
  // Large thread reads run on the worker connection so they do not stall the main event loop.
  // The byte cut happens there too: only the page and the first row after it, which marks an older page, reach this thread.
  const rows = await db.$queryRawInWorker(
    `SELECT * FROM (SELECT *, TOTAL(${MESSAGE_BYTES_SQL}) OVER page AS "pageBytes", ROW_NUMBER() OVER page AS "pageRow"
      FROM (${INCIDENT_MESSAGE_ROW_SQL} AND "sortOrder" < ? ORDER BY "sortOrder" DESC LIMIT ?) WINDOW page AS (ORDER BY "sortOrder" DESC))
    WHERE "pageRow" <= 2 OR "pageBytes" - COALESCE(${MESSAGE_BYTES_SQL}, 0) <= ? ORDER BY "sortOrder" DESC`,
    threadId, before ?? Number.MAX_SAFE_INTEGER, INCIDENT_MESSAGE_PAGE_ROWS + 1, INCIDENT_MESSAGE_PAGE_BYTES,
  )
  let count = 0
  for (const row of rows.slice(0, INCIDENT_MESSAGE_PAGE_ROWS)) {
    // A single oversized message still loads, so the page is never empty.
    if (count > 0 && Number(row.pageBytes) > INCIDENT_MESSAGE_PAGE_BYTES) break
    count += 1
  }
  const page = rows.slice(0, count).reverse()
  return {
    messages: page.map((row) => normalizeIncidentMessageRow(row)),
    before: count < rows.length ? Number(page[0].sortOrder) : null,
  }
}

// Message ids are unique across threads; an id owned by another thread is
// ignored rather than moved, so one thread's write never rewrites another's.
const MESSAGE_CONTENT_UPDATES = `"kind"=excluded."kind","messageJson"=excluded."messageJson","updatedAt"=excluded."updatedAt"`

function ensureIncidentThreadStatement(threadId: string, now: string): BatchStatement {
  // The agent can answer before the renderer saved a new thread's row.
  return {
    sql: `INSERT INTO "IncidentThread" ("id","title","prompt","state","createdAt","updatedAt")
      VALUES (?,'New Incident','','IDLE',?,?) ON CONFLICT("id") DO NOTHING`,
    parameters: [threadId, now, now],
  }
}

/**
 * Replaces one incident thread's messages in a single transaction. Rows are
 * keyed by message id, so unchanged messages are not rewritten. Only the agent
 * runtime, which owns the full list, calls this; `changedIndexes` upserts only those rows.
 */
export async function saveIncidentThreadMessages(
  db: Pick<DesktopStateDatabase, '$executeBatch'>,
  threadId: string,
  rawMessages: readonly unknown[],
  changedIndexes?: readonly number[],
): Promise<void> {
  if (threadId.length === 0) throw new Error('Incident thread id is required')
  const now = new Date().toISOString()
  const indexes = changedIndexes ?? rawMessages.map((_, index) => index)
  const rowIds = new Set<string>()
  const statements: BatchStatement[] = [ensureIncidentThreadStatement(threadId, now)]
  for (const index of indexes) {
    const message = normalizeChatMessage(rawMessages[index])
    if (message === null) continue
    const messageId = asString(message.id)
    // A repeated id gets a positional row id, so a partial save must look at the earlier messages.
    let duplicate: boolean
    if (changedIndexes === undefined) {
      duplicate = rowIds.has(messageId)
    } else {
      duplicate = rawMessages.slice(0, index).some((raw) => asString(normalizeChatMessage(raw)?.id) === messageId)
    }
    const rowId = messageId.length > 0 && !duplicate ? messageId : `${threadId}:${String(index)}`
    rowIds.add(rowId)
    statements.push({
      sql: `INSERT INTO "IncidentMessage" ("id","threadId","sortOrder","kind","messageJson","createdAt","updatedAt")
        VALUES (?,?,?,?,?,?,?) ON CONFLICT("id") DO UPDATE SET
        "sortOrder"=excluded."sortOrder",${MESSAGE_CONTENT_UPDATES}
        WHERE "IncidentMessage"."threadId" = excluded."threadId"
          AND ("IncidentMessage"."messageJson" IS NOT excluded."messageJson" OR "IncidentMessage"."sortOrder" IS NOT excluded."sortOrder")`,
      parameters: [rowId, threadId, index, message.kind, serializeIncidentMessage(message), now, now],
    })
  }
  const lastMessage = normalizeChatMessage(rawMessages[rawMessages.length - 1])
  if (changedIndexes === undefined) statements.push({
    sql: 'DELETE FROM "IncidentMessage" WHERE "threadId" = ? AND "id" NOT IN (SELECT value FROM json_each(?))',
    parameters: [threadId, JSON.stringify([...rowIds])],
  })
  statements.push({
    sql: 'UPDATE "IncidentThread" SET "lastMessagePreview" = ?, "updatedAt" = ? WHERE "id" = ?',
    parameters: [getIncidentPreviewFromMessages(lastMessage === null ? [] : [lastMessage]), now, threadId],
  })
  await db.$executeBatch(statements)
}

/**
 * Appends messages after a thread's last stored message in one batch. Nothing
 * is deleted, so a renderer that has not loaded the history cannot drop it.
 */
async function appendIncidentThreadMessages(
  db: Pick<DesktopStateDatabase, '$executeBatch'>,
  threadId: string,
  rawMessages: readonly unknown[],
): Promise<void> {
  if (threadId.length === 0) throw new Error('Incident thread id is required')
  const messages = rawMessages.map(normalizeChatMessage).filter((message) => message !== null)
  if (messages.length === 0) return
  const now = new Date().toISOString()
  const rowIds = new Set<string>()
  const statements: BatchStatement[] = [ensureIncidentThreadStatement(threadId, now)]
  for (const message of messages) {
    const messageId = asString(message.id)
    const rowId = messageId.length > 0 && !rowIds.has(messageId) ? messageId : `${threadId}:${crypto.randomUUID()}`
    rowIds.add(rowId)
    statements.push({
      sql: `INSERT INTO "IncidentMessage" ("id","threadId","sortOrder","kind","messageJson","createdAt","updatedAt")
        VALUES (?,?,(SELECT COALESCE(MAX("sortOrder"), -1) + 1 FROM "IncidentMessage" WHERE "threadId" = ?),?,?,?,?)
        ON CONFLICT("id") DO UPDATE SET ${MESSAGE_CONTENT_UPDATES}
        WHERE "IncidentMessage"."threadId" = excluded."threadId" AND "IncidentMessage"."messageJson" IS NOT excluded."messageJson"`,
      parameters: [rowId, threadId, threadId, message.kind, serializeIncidentMessage(message), now, now],
    })
  }
  statements.push({
    sql: 'UPDATE "IncidentThread" SET "lastMessagePreview" = COALESCE(?, "lastMessagePreview"), "updatedAt" = ? WHERE "id" = ?',
    parameters: [getIncidentPreviewFromMessages(messages), now, threadId],
  })
  await db.$executeBatch(statements)
}

export function createDesktopStateHandlers(
  db: DesktopStateDatabase,
){
  const store = new DesktopStateStore(db)

  return {
    'incidents:list': async () => {
      return store.listIncidentThreads()
    },
    'incidents:getThreadMessages': async (payload: unknown) => {
      const { threadId, before } = asObject(payload)
      return loadIncidentThreadMessagePage(db, asString(threadId), typeof before === 'number' ? before : undefined)
    },
    'incidents:saveThread': async (payload: unknown) => {
      return store.saveThread(asObject(payload).thread)
    },
    'incidents:appendThreadMessages': async (payload: unknown) => {
      const { threadId, messages } = asObject(payload)
      await appendIncidentThreadMessages(db, asString(threadId), Array.isArray(messages) ? messages : [])
      return { ok: true }
    },
    'desktopState:bootstrap': async (payload: unknown) => {
      return store.bootstrap(asObject(payload))
    },
    'desktopState:syncRunbooks': async (payload: unknown) => {
      return store.syncRunbooks(asObject(payload))
    },
    'desktopState:syncResults': async (payload: unknown) => {
      return store.syncResults(asObject(payload))
    },
  }
}
