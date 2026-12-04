import type { JsonInputObject, JsonObject } from './json.types.js'
import os from 'os'
import { mkdtemp, rm } from 'fs/promises'
import path from 'path'
import { codingAgentsLogger as log } from './logger.js'
import type { CodexAppServerClient, JsonRpcId } from './codex-app-server-client.js'
import { HOST_MCP_SERVER_NAME, type HostMcpEndpoint } from './host-mcp-server.service.js'
import type { LocalAiStreamDelta, LocalAiExecutionResult } from './types.js'
import {
  getCodexPolicies,
  normalizeAccessLevel,
  type AccessLevel,
  DEFAULT_ACCESS_LEVEL,
} from './composer.js'
import { getErrorMessage } from '@bitsentry-ce/core'
import { getHostTools } from '@bitsentry-ce/core/features/agent-runtime'
import { buildRunbookOnlyScope } from './runbook-only-scope.js'
import { borrowCodexAppServer } from './codex-app-server-pool.js'

type LocalAiTextStreamDelta = LocalAiStreamDelta & { type: 'text'; text?: string }

const CODEX_MODELS_WITHOUT_REASONING_SUMMARIES = new Set([
  'gpt-5.3-codex-spark',
])
const CODEX_MCP_ELICITATION_METHOD = 'mcpServer/elicitation/request'

export interface CodexDebugRecorder {
  recordEvent(stage: string, data: JsonObject): void
  recordAnomaly(stage: string, data: JsonObject): void
}

export interface CodexExecutionOptions {
  prompt: string
  binaryPath: string
  abortController: AbortController
  cwd?: string
  model?: string
  accessLevel?: AccessLevel
  traitValues?: Record<string, string | boolean>
  codexArgs?: string[]
  mcpEndpoint?: HostMcpEndpoint
  onDelta?: (delta: LocalAiStreamDelta) => void
  debug?: CodexDebugRecorder
  systemPrompt?: string
}

function asRecord(value: unknown): JsonObject | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  return Object.fromEntries(Object.entries(value))
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  return undefined
}

function readString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) {
    return value
  }
  return undefined
}

function readStringField(
  record: JsonObject | undefined,
  key: string,
): string | undefined {
  return readString(record?.[key])
}

type CodexApprovalChoice = 'allow-host-tool' | 'allow-file-change' | 'allow-full-access' | 'deny'

type CodexApprovalResponse = { choice: CodexApprovalChoice; result: JsonObject }

function codexMcpElicitationMetadata(params: unknown): JsonObject | undefined {
  return asRecord(asRecord(params)?._meta)
}

function isBitsentryMcpToolApprovalElicitation(params: unknown): boolean {
  const record = asRecord(params)
  const requestedSchema = asRecord(record?.requestedSchema)
  const properties = asRecord(requestedSchema?.properties)

  // Codex does not associate this elicitation channel with an MCP tool item.
  // bitsentry exposes only getHostTools(), so server-level approval is complete
  // while that server-surface invariant remains true.
  return readStringField(record, 'serverName') === HOST_MCP_SERVER_NAME &&
    readStringField(record, 'mode') === 'form' &&
    readStringField(requestedSchema, 'type') === 'object' &&
    properties !== undefined &&
    Object.keys(properties).length === 0
}

function summarizeCodexMcpElicitation(params: unknown): JsonObject {
  const record = asRecord(params)
  const metadata = codexMcpElicitationMetadata(params)
  return {
    paramKeys: record === undefined ? [] : Object.keys(record).sort(),
    serverName: readStringField(record, 'serverName')?.slice(0, 120) ?? null,
    mode: readStringField(record, 'mode') ?? null,
    metadataKeys: metadata === undefined ? [] : Object.keys(metadata).sort(),
    approvalKind: readStringField(metadata, 'codex_approval_kind') ?? null,
    requestedSchemaShape: summarizeRequestedSchema(record?.requestedSchema),
  }
}

function summarizeRequestedSchema(value: unknown): JsonObject | null {
  const schema = asRecord(value)
  if (schema === undefined) return null

  const properties = asRecord(schema.properties)
  return {
    keys: Object.keys(schema).sort(),
    type: readStringField(schema, 'type') ?? null,
    propertyKeys: properties === undefined ? null : Object.keys(properties).sort(),
  }
}

export function chooseCodexApprovalResponse(
  method: string,
  params: unknown,
  accessLevel: AccessLevel,
  isBitsentryHostToolCall = false,
): CodexApprovalResponse | undefined {
  switch (method) {
    case CODEX_MCP_ELICITATION_METHOD:
      return chooseCodexMcpElicitationResponse(params)
    case 'item/tool/requestUserInput':
      return chooseCodexUserInputResponse(params, isBitsentryHostToolCall)
    case 'item/fileChange/requestApproval':
      return chooseCodexFileChangeApprovalResponse(accessLevel)
    case 'item/commandExecution/requestApproval':
      return chooseCodexCommandApprovalResponse(accessLevel)
    case 'item/permissions/requestApproval':
      return chooseCodexPermissionsApprovalResponse(params, accessLevel)
    default:
      return undefined
  }
}

function chooseCodexMcpElicitationResponse(params: unknown): CodexApprovalResponse {
  if (isBitsentryMcpToolApprovalElicitation(params)) {
    return { choice: 'allow-host-tool', result: { action: 'accept', content: {}, _meta: null } }
  }
  return { choice: 'deny', result: { action: 'decline', content: null, _meta: null } }
}

function chooseCodexUserInputResponse(params: unknown, isBitsentryHostToolCall: boolean): CodexApprovalResponse {
  const questions = Array.isArray(asRecord(params)?.questions) ? asRecord(params)?.questions as unknown[] : []
  const answer = isBitsentryHostToolCall ? 'Allow' : '__codex_mcp_decline__'
  const answers = Object.fromEntries(questions.flatMap((question) => {
    const id = readStringField(asRecord(question), 'id')
    return id === undefined ? [] : [[id, { answers: [answer] }]]
  }))
  return { choice: isBitsentryHostToolCall ? 'allow-host-tool' : 'deny', result: { answers } }
}

function chooseCodexFileChangeApprovalResponse(accessLevel: AccessLevel): CodexApprovalResponse {
  const fullAccess = accessLevel === 'full-access'
  return {
    choice: fullAccess || accessLevel === 'auto-accept-edits' ? 'allow-file-change' : 'deny',
    result: { decision: fullAccess ? 'acceptForSession' : 'accept' },
  }
}

function chooseCodexCommandApprovalResponse(accessLevel: AccessLevel): CodexApprovalResponse {
  const fullAccess = accessLevel === 'full-access'
  return {
    choice: fullAccess ? 'allow-full-access' : 'deny',
    result: { decision: fullAccess ? 'acceptForSession' : 'decline' },
  }
}

function chooseCodexPermissionsApprovalResponse(params: unknown, accessLevel: AccessLevel): CodexApprovalResponse {
  const fullAccess = accessLevel === 'full-access'
  const permissions = asRecord(asRecord(params)?.permissions) ?? {}
  return {
    choice: fullAccess ? 'allow-full-access' : 'deny',
    result: { permissions: fullAccess ? permissions : {}, scope: fullAccess ? 'session' : 'turn' },
  }
}

export function isBitsentryMcpToolItem(item: JsonObject | undefined): boolean {
  return item?.type === 'mcpToolCall' &&
    readStringField(item, 'server') === HOST_MCP_SERVER_NAME &&
    getHostTools().some((hostTool) => hostTool.name === readStringField(item, 'tool'))
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = asNumber(value)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function firstNumberField(
  records: Array<JsonObject | undefined>,
  keys: string[],
): number | undefined {
  for (const record of records) {
    if (record === undefined) continue
    for (const key of keys) {
      const parsed = asNumber(record[key])
      if (parsed !== undefined) return parsed
    }
  }
  return undefined
}

function isAbortSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/** A shared app-server carries several threads; messages for other threads are not ours. */
function isForeignThreadMessage(params: unknown, threadId: string | undefined): boolean {
  const record = asRecord(params)
  const messageThreadId =
    readStringField(record, 'threadId') ??
    readStringField(asRecord(record?.thread), 'id')
  return messageThreadId !== undefined && messageThreadId !== threadId
}

function parseCodexTokenUsage(
  params: JsonObject | undefined,
): LocalAiExecutionResult['tokenUsage'] | undefined {
  const tokenUsage = asRecord(params?.tokenUsage)
  if (tokenUsage === undefined) {
    return undefined
  }

  const total = asRecord(tokenUsage.total)
  const last = asRecord(tokenUsage.last)

  const usageRecords = [last, total]
  const inputTokens = firstNumberField(usageRecords, [
    'inputTokens',
    'input_tokens',
  ])
  const outputTokens = firstNumberField(usageRecords, [
    'outputTokens',
    'output_tokens',
  ])
  const contextTokens = firstNumberField(usageRecords, [
    'totalTokens',
    'total_tokens',
  ])
  const contextLimit = firstNumber(
    tokenUsage.modelContextWindow,
    tokenUsage.model_context_window,
  )

  if (
    inputTokens == null &&
    outputTokens == null &&
    contextTokens == null &&
    contextLimit == null
  ) {
    return undefined
  }

  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    contextTokens,
    contextLimit,
  }
}

function getCompletedAgentMessageText(item: JsonObject | undefined): string | undefined {
  if (item?.type !== 'agentMessage') {
    return undefined
  }

  if (typeof item.text === 'string') {
    return item.text
  }

  const message = asRecord(item.message)
  return readStringField(message, 'text')
}

function getNotificationTextDelta(params: JsonObject | undefined): string | undefined {
  const delta = params?.delta ?? params?.textDelta
  return readString(delta)
}

export function codexStreamDeltasFromNotification(
  method: string,
  params: unknown,
): LocalAiStreamDelta[] {
  const record = asRecord(params)
  const text = getNotificationTextDelta(record)
  if (text === undefined) {
    return []
  }

  if (method === 'item/agentMessage/delta') {
    return [{ type: 'text', text }]
  }

  if (
    method === 'item/reasoning/textDelta' ||
    method === 'item/reasoning/summaryTextDelta'
  ) {
    return [{ type: 'reasoning', text }]
  }

  if (
    method === 'item/commandExecution/outputDelta' ||
    method === 'item/fileChange/outputDelta'
  ) {
    return [{ type: 'command_output', text }]
  }

  return []
}

export function normalizeCodexExecutionError(err: unknown): Error {
  const message = getErrorMessage(err)
  const normalizedMessage = message.toLowerCase()
  const isConfigLoadError =
    message.includes('failed to load configuration:') &&
    message.includes('config.toml')

  if (!isConfigLoadError) {
    if (
      /not supported when using codex with a chatgpt account|unsupported model|model .* (?:does not exist|not found|is not supported|unknown)/.test(normalizedMessage)
    ) {
      return new Error(`Codex model unavailable: ${message}`)
    }
    if (
      /unauthori[sz]ed|forbidden|access denied|not authenticated|permission|entitlement/.test(normalizedMessage)
    ) {
      return new Error(`Codex account access unauthorized: ${message}`)
    }
    if (err instanceof Error) return err
    return new Error(message)
  }

  let hint = 'Update your Codex config to use supported values.'
  if (message.includes('expected `fast` or `flex`')) {
    hint = 'Set `service_tier` in your Codex config to `flex` or `fast`.'
  }

  return new Error(`Codex configuration error: ${message}\n${hint}`)
}

/**
 * `codex app-server` ignores the global `--model` flag; threads silently fall
 * back to the model in ~/.codex/config.toml. The only override the app-server
 * honors is the `-c model="..."` config form, so the requested model must be
 * passed that way or the user's config default runs instead.
 */
export function withCodexModelArgs(
  codexArgs: string[],
  model: string | undefined,
): string[] {
  const args = [...codexArgs]
  if (model === undefined || model.length === 0) {
    return args
  }

  if (!hasCodexModelOverride(args)) {
    args.push('-c', `model="${model.replace(/"/g, '')}"`)
  }

  const reasoningSummariesUnsupported = CODEX_MODELS_WITHOUT_REASONING_SUMMARIES.has(model)
  if (reasoningSummariesUnsupported && !hasCodexReasoningSummaryOverride(args)) {
    args.push('-c', 'model_reasoning_summary="none"')
  }

  return args
}

function hasCodexModelOverride(args: string[]): boolean {
  return args.some((arg, index) =>
    arg === '--model' || arg.startsWith('--model=') || (arg.startsWith('model=') && args[index - 1] === '-c'),
  )
}

function hasCodexReasoningSummaryOverride(args: string[]): boolean {
  return args.some((arg, index) => arg.startsWith('model_reasoning_summary=') && args[index - 1] === '-c')
}

function withCodexAccessArgs(codexArgs: string[], accessLevel: AccessLevel): string[] {
  const args = [...codexArgs]
  if (accessLevel === 'auto-accept-edits') {
    args.push('-c', 'features.shell_tool=false')
  }
  return args
}

function scopedElicitationField(
  elicitation: ReturnType<typeof summarizeCodexMcpElicitation> | undefined,
  params: unknown,
) {
  if (elicitation === undefined) return {}
  return {
    elicitation: {
      ...elicitation,
      serverScopedHostApproval: isBitsentryMcpToolApprovalElicitation(params),
    },
  }
}

function codexThreadConfig(mcpEndpoint: CodexExecutionOptions['mcpEndpoint']) {
  if (mcpEndpoint === undefined) return undefined
  return {
    include_permissions_instructions: false,
    include_apps_instructions: false,
    include_collaboration_mode_instructions: false,
    project_doc_max_bytes: 0,
    features: { apps: false, plugins: false },
    skills: { include_instructions: false },
    mcp_servers: {
      bitsentry: {
        command: mcpEndpoint.command,
        args: mcpEndpoint.args,
        env: mcpEndpoint.env,
      },
    },
  }
}

function codexInstructionFields(instructions: string | undefined) {
  if (instructions === undefined) return {}
  return { baseInstructions: instructions, developerInstructions: '' }
}

type CodexTurnState = {
  output: string
  threadId: string | undefined
  activeTurnId: string | undefined
  tokenUsage: LocalAiExecutionResult['tokenUsage']
  pendingAssistantMessageBreak: boolean
  streamedAgentMessageIds: Set<string>
  bitsentryMcpToolItemIds: Set<string>
  tokenUsageSeen: Promise<void>
  resolveTokenUsageSeen: (() => void) | undefined
}

type CodexNotificationContext = {
  options: CodexExecutionOptions
  effectiveAccessLevel: AccessLevel
}

const CODEX_MAX_OUTPUT_LENGTH = 50_000

function createCodexTurnState(): CodexTurnState {
  const state: CodexTurnState = {
    output: '',
    threadId: undefined,
    activeTurnId: undefined,
    tokenUsage: undefined,
    pendingAssistantMessageBreak: false,
    streamedAgentMessageIds: new Set<string>(),
    bitsentryMcpToolItemIds: new Set<string>(),
    tokenUsageSeen: Promise.resolve(),
    resolveTokenUsageSeen: undefined,
  }
  state.tokenUsageSeen = new Promise<void>((resolve) => {
    state.resolveTokenUsageSeen = resolve
  })
  return state
}

function appendCodexAssistantText(state: CodexTurnState, text: string): string {
  if (text.length === 0) return ''
  let prefix = ''
  if (
    state.pendingAssistantMessageBreak &&
    state.output.trim().length > 0 &&
    !/\s$/.test(state.output)
  ) {
    prefix = '\n\n'
  }
  state.pendingAssistantMessageBreak = false
  const nextText = `${prefix}${text}`
  state.output += nextText
  if (state.output.length > CODEX_MAX_OUTPUT_LENGTH) {
    state.output = state.output.slice(0, CODEX_MAX_OUTPUT_LENGTH)
  }
  return nextText
}

function handleCodexAgentMessageDelta(
  state: CodexTurnState,
  params: JsonObject | undefined,
  context: CodexNotificationContext,
): void {
  const itemId = readStringField(params, 'itemId')
  if (itemId !== undefined) state.streamedAgentMessageIds.add(itemId)
  const deltas = codexStreamDeltasFromNotification('item/agentMessage/delta', params)
  const textDelta = deltas.find(
    (delta): delta is LocalAiTextStreamDelta => delta.type === 'text',
  )
  if (
    textDelta?.text === undefined ||
    textDelta.text.length === 0 ||
    state.output.length >= CODEX_MAX_OUTPUT_LENGTH
  ) {
    return
  }
  const emittedText = appendCodexAssistantText(state, textDelta.text)
  context.options.debug?.recordEvent('codex.delta_received', {
    provider: 'codex',
    accessLevel: context.effectiveAccessLevel,
    threadId: state.threadId ?? null,
    turnId: state.activeTurnId ?? null,
    deltaKind: textDelta.type,
    deltaLength: textDelta.text.length,
    accumulatedLength: state.output.length,
  })
  if (emittedText.length > 0) context.options.onDelta?.({ type: 'text', text: emittedText })
}

function handleCodexCompletedItem(
  state: CodexTurnState,
  params: JsonObject | undefined,
  context: CodexNotificationContext,
): void {
  const item = asRecord(params?.item)
  const finalText = getCompletedAgentMessageText(item)
  const itemId = readStringField(item, 'id') ?? readStringField(params, 'itemId')
  const streamed = itemId !== undefined && state.streamedAgentMessageIds.has(itemId)
  const shouldAppendCompletedText =
    finalText !== undefined &&
    (itemId !== undefined ? !streamed : state.output.length === 0)
  if (!shouldAppendCompletedText || finalText === undefined) return
  const emittedText = appendCodexAssistantText(state, finalText)
  context.options.debug?.recordAnomaly('codex.completed_without_stream_deltas', {
    provider: 'codex',
    accessLevel: context.effectiveAccessLevel,
    threadId: state.threadId ?? null,
    turnId: state.activeTurnId ?? null,
    finalTextLength: emittedText.length,
  })
  if (emittedText.length > 0) context.options.onDelta?.({ type: 'text', text: emittedText })
}

function handleCodexStartedItem(
  state: CodexTurnState,
  params: JsonObject | undefined,
): void {
  const item = asRecord(params?.item)
  const itemId = readStringField(item, 'id')
  if (itemId !== undefined && isBitsentryMcpToolItem(item)) {
    state.bitsentryMcpToolItemIds.add(itemId)
  }
  const itemType = readStringField(item, 'type')
  if (itemType === 'agentMessage' && state.output.trim().length > 0) {
    state.pendingAssistantMessageBreak = true
  }
}

function handleCodexItemNotification(
  state: CodexTurnState,
  notification: { method: string; params: unknown },
  params: JsonObject | undefined,
  context: CodexNotificationContext,
): boolean {
  switch (notification.method) {
    case 'item/agentMessage/delta':
      handleCodexAgentMessageDelta(state, params, context)
      return true
    case 'item/completed':
      handleCodexCompletedItem(state, params, context)
      return true
    case 'item/started':
      handleCodexStartedItem(state, params)
      return true
    case 'item/reasoning/textDelta':
    case 'item/reasoning/summaryTextDelta':
    case 'item/commandExecution/outputDelta':
    case 'item/commandExecution/terminalInteraction':
    case 'item/fileChange/outputDelta':
      for (const delta of codexStreamDeltasFromNotification(notification.method, params)) {
        context.options.onDelta?.(delta)
      }
      return true
    default:
      return false
  }
}

function handleCodexLifecycleNotification(
  state: CodexTurnState,
  notification: { method: string; params: unknown },
  params: JsonObject | undefined,
  context: CodexNotificationContext,
): boolean {
  switch (notification.method) {
    case 'thread/started': {
      const thread = asRecord(params?.thread)
      state.threadId =
        state.threadId ??
        readStringField(thread, 'id') ??
        readStringField(params, 'threadId')
      return true
    }
    case 'turn/started': {
      const turn = asRecord(params?.turn)
      state.activeTurnId = readStringField(turn, 'id') ?? readStringField(params, 'turnId')
      context.options.onDelta?.({ type: 'status', status: 'started' })
      return true
    }
    case 'thread/tokenUsage/updated': {
      const nextTokenUsage = parseCodexTokenUsage(params)
      if (nextTokenUsage !== undefined) {
        state.tokenUsage = nextTokenUsage
        context.options.onDelta?.({ type: 'token_usage', tokenUsage: nextTokenUsage })
        state.resolveTokenUsageSeen?.()
        state.resolveTokenUsageSeen = undefined
      }
      return true
    }
    case 'turn/completed':
    case 'thread/completed':
      state.activeTurnId = undefined
      context.options.onDelta?.({ type: 'status', status: 'completed' })
      return true
    case 'turn/error':
    case 'thread/error': {
      const message = readStringField(params, 'message') ?? readStringField(params, 'error')
      log.warn('[codex-provider] Turn/thread error:', message)
      state.activeTurnId = undefined
      context.options.onDelta?.({ type: 'status', status: 'failed' })
      return true
    }
    default:
      return false
  }
}

function handleCodexNotification(
  state: CodexTurnState,
  notification: { method: string; params: unknown },
  context: CodexNotificationContext,
): void {
  if (isForeignThreadMessage(notification.params, state.threadId)) return
  const params = asRecord(notification.params)
  if (handleCodexLifecycleNotification(state, notification, params, context)) return
  handleCodexItemNotification(state, notification, params, context)
}

async function startCodexThread(
  activeClient: CodexAppServerClient,
  options: CodexExecutionOptions,
  cwd: string,
): Promise<string | undefined> {
  const mcpEndpoint = options.mcpEndpoint
  let incidentInstructions: string | undefined
  if (mcpEndpoint !== undefined) {
    incidentInstructions = [
      options.systemPrompt,
      buildRunbookOnlyScope(mcpEndpoint.scopeOptions),
    ].filter((instruction): instruction is string =>
      instruction !== undefined && instruction.trim().length > 0,
    ).join('\n\n')
  }
  const threadConfig = codexThreadConfig(mcpEndpoint)
  if (threadConfig !== undefined && mcpEndpoint !== undefined) {
    const configuredHostTools = getHostTools()
    log.info('[codex-provider] configured host tools', {
      agentSessionId: mcpEndpoint.agentSessionId,
      toolNames: configuredHostTools.map((hostTool) => hostTool.name),
    })
  }
  const threadResult = asRecord(await activeClient.sendRequest('thread/start', {
    cwd,
    ...(threadConfig === undefined ? {} : { config: threadConfig }),
    ...codexInstructionFields(incidentInstructions),
  }))
  const thread = asRecord(threadResult?.thread)
  const threadId = readStringField(thread, 'id') ?? readStringField(threadResult, 'threadId')
  if (isAbortSignalAborted(options.abortController.signal)) {
    throw new Error('Codex turn cancelled before it started')
  }
  return threadId
}

async function startCodexTurn(
  activeClient: CodexAppServerClient,
  options: CodexExecutionOptions,
  effectiveAccessLevel: AccessLevel,
  threadId: string | undefined,
): Promise<string | undefined> {
  const policies = getCodexPolicies(effectiveAccessLevel)
  const effortValue = options.traitValues?.effort
  let prompt = options.prompt
  if (options.mcpEndpoint === undefined && options.systemPrompt?.trim()) {
    prompt = [options.systemPrompt, options.prompt].join('\n\n')
  }
  const turnStartPayload: JsonInputObject = {
    threadId,
    input: [{ type: 'text', text: prompt, text_elements: [] }],
    approvalPolicy: policies.approvalPolicy,
    sandboxPolicy: policies.sandboxPolicy,
  }
  if (typeof effortValue === 'string' && effortValue.length > 0) {
    turnStartPayload.model_params = { reasoning: { effort: effortValue } }
  }
  const turnResult = asRecord(await activeClient.sendRequest('turn/start', turnStartPayload))
  const turn = asRecord(turnResult?.turn)
  const activeTurnId = readStringField(turn, 'id') ?? readStringField(turnResult, 'turnId')
  if (threadId !== undefined && activeTurnId !== undefined) {
    const steerThreadId = threadId
    const steerTurnId = activeTurnId
    options.onDelta?.({
      type: 'steer_handle',
      steer: async (text) => {
        await activeClient.sendRequest('turn/steer', {
          threadId: steerThreadId,
          expectedTurnId: steerTurnId,
          input: [{ type: 'text', text, text_elements: [] }],
        })
      },
    })
  }
  return activeTurnId
}

function handleCodexExecutionError(options: CodexExecutionOptions, error: unknown): void {
  if (isAbortSignalAborted(options.abortController.signal)) {
    options.onDelta?.({ type: 'status', status: 'cancelled' })
    return
  }
  const normalizedError = normalizeCodexExecutionError(error)
  log.error('[codex-provider] Execution error:', normalizedError)
  options.onDelta?.({ type: 'status', status: 'failed' })
  throw normalizedError
}

type CodexCleanupOptions = {
  options: CodexExecutionOptions
  client: CodexAppServerClient | undefined
  lease: ReturnType<typeof borrowCodexAppServer>
  scratchDirectory: string | undefined
  stderrMark: number
  turnSucceeded: boolean
  threadId: string | undefined
  onAbort: () => void
  onNotification: (notification: { method: string; params: unknown }) => void
  handleServerRequest: (request: { id: JsonRpcId; method: string; params: unknown }) => void
}

async function cleanupCodexExecution(cleanup: CodexCleanupOptions): Promise<void> {
  const {
    options,
    client,
    lease,
    scratchDirectory,
    stderrMark,
    turnSucceeded,
    threadId,
    onAbort,
    onNotification,
    handleServerRequest,
  } = cleanup
  options.onDelta?.({ type: 'steer_handle', steer: null })
  options.abortController.signal.removeEventListener('abort', onAbort)
  client?.removeListener('notification', onNotification)
  client?.removeListener('serverRequest', handleServerRequest)
  const stderrTail = client?.getStderrTail(stderrMark).trim() ?? ''
  if (stderrTail.length > 0) {
    log.warn('[codex-provider] subprocess stderr tail', {
      agentSessionId: options.mcpEndpoint?.agentSessionId ?? 'unknown',
      stderrTail,
    })
  }
  if (turnSucceeded && threadId !== undefined) {
    client?.sendRequest('thread/unsubscribe', { threadId }).catch(() => {})
  } else {
    lease.retire()
  }
  await lease.release()
  if (scratchDirectory !== undefined) await rm(scratchDirectory, { recursive: true, force: true })
}

function codexEmptyOutputError(
  client: CodexAppServerClient | undefined,
  stderrMark: number,
  output: string,
): string | undefined {
  if (output.trim().length > 0) return undefined
  const stderrTail = client?.getStderrTail(stderrMark).trim() ?? ''
  if (stderrTail.length > 0) return stderrTail
  return undefined
}

export async function executeCodex(
  options: CodexExecutionOptions,
): Promise<LocalAiExecutionResult> {
  const effectiveAccessLevel = normalizeAccessLevel(
    options.accessLevel ?? DEFAULT_ACCESS_LEVEL,
  )
  // Codex treats its thread cwd as the workspace sandbox root. Safe Tools
  // must never inherit the broad system temp directory, where unrelated app
  // data (including the live SQLite database) can be readable.
  let scratchDirectory: string | undefined
  if (options.cwd === undefined && effectiveAccessLevel !== 'full-access') {
    scratchDirectory = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-codex-'))
  }
  const cwd = options.cwd ?? scratchDirectory ?? os.tmpdir()
  const codexArgs = withCodexAccessArgs(
    withCodexModelArgs(options.codexArgs ?? [], options.model),
    effectiveAccessLevel,
  )
  let effectiveCodexArgs: string[] | undefined
  if (codexArgs.length > 0) {
    effectiveCodexArgs = codexArgs
  }
  if (isAbortSignalAborted(options.abortController.signal)) {
    if (scratchDirectory !== undefined) await rm(scratchDirectory, { recursive: true, force: true })
    return { output: '', exitCode: -1 }
  }

  // The thread gets the per-turn cwd; the process cwd must outlive this turn.
  const lease = borrowCodexAppServer({
    binaryPath: options.binaryPath,
    cwd: options.cwd ?? os.tmpdir(),
    args: effectiveCodexArgs,
    isolatedSessionId: options.mcpEndpoint?.agentSessionId,
  })
  let client: CodexAppServerClient | undefined
  let stderrMark = 0

  const state = createCodexTurnState()

  const onAbort = () => {
    if (client !== undefined && state.threadId !== undefined && state.activeTurnId !== undefined) {
      client.sendRequest('turn/interrupt', { threadId: state.threadId, turnId: state.activeTurnId }).catch(() => {
        // Interrupt failed; the process is retired below.
      })
    }
    // The client owns the bounded SIGTERM/SIGKILL escalation; a process
    // another turn still uses is only retired, not killed.
    lease.abort()
  }

  options.abortController.signal.addEventListener('abort', onAbort, { once: true })

  const onNotification = (notification: { method: string; params: unknown }) => {
    handleCodexNotification(state, notification, { options, effectiveAccessLevel })
  }

  const onServerRequest = (activeClient: CodexAppServerClient, request: { id: JsonRpcId; method: string; params: unknown }) => {
    if (isForeignThreadMessage(request.params, state.threadId)) return
    const requestParams = asRecord(request.params)
    const itemId = readStringField(requestParams, 'itemId')
    const decision = chooseCodexApprovalResponse(
      request.method,
      request.params,
      effectiveAccessLevel,
      itemId !== undefined && state.bitsentryMcpToolItemIds.has(itemId),
    )
    let elicitation: ReturnType<typeof summarizeCodexMcpElicitation> | undefined
    if (request.method === CODEX_MCP_ELICITATION_METHOD) {
      elicitation = summarizeCodexMcpElicitation(request.params)
    }
    if (decision === undefined) {
      log.info('[codex-provider] approval decision', {
        agentSessionId: options.mcpEndpoint?.agentSessionId ?? 'unknown',
        method: request.method,
        choice: 'deny',
        ...(elicitation === undefined ? {} : { elicitation }),
      })
      activeClient.respondToServerRequestError(request.id, 'Method not supported')
      return
    }
    log.info('[codex-provider] approval decision', {
      agentSessionId: options.mcpEndpoint?.agentSessionId ?? 'unknown',
      method: request.method,
      choice: decision.choice,
      itemId: itemId ?? null,
      responsePayloadKeys: Object.keys(decision.result).sort(),
      ...scopedElicitationField(elicitation, request.params),
    })
    activeClient.respondToServerRequest(request.id, decision.result)
  }
  const handleServerRequest = (request: { id: JsonRpcId; method: string; params: unknown }) => {
    if (client !== undefined) onServerRequest(client, request)
  }

  let turnSucceeded = false
  try {
    options.onDelta?.({ type: 'status', status: 'started' })

    client = (await lease.ready).client
    const activeClient = client
    stderrMark = activeClient.stderrMark()
    activeClient.on('notification', onNotification)
    activeClient.on('serverRequest', handleServerRequest)

    state.threadId = await startCodexThread(activeClient, options, cwd) ?? state.threadId

    // Register completion listener BEFORE starting the turn to avoid missing
    // events that arrive back-to-back with the turn/start response.
    // Suppress unhandled rejection if turn/start fails before we await this.
    const turnCompletion = new Promise<void>((resolve, reject) => {
      const stopWatching = () => {
        activeClient.removeListener('notification', onTurnNotification)
        activeClient.removeListener('closed', onClosed)
        options.abortController.signal.removeEventListener('abort', onTurnAbort)
      }
      const onTurnNotification = (notification: { method: string; params: unknown }) => {
        if (isForeignThreadMessage(notification.params, state.threadId)) return
        if (
          notification.method === 'turn/completed' ||
          notification.method === 'thread/completed'
        ) {
          stopWatching()
          // A turn can "complete" in a failed state (for example a 400 from
          // the model endpoint). Treating that as success silently drops the
          // provider's error and yields an empty result.
          const turn = asRecord(asRecord(notification.params)?.turn)
          const turnStatus = readStringField(turn, 'status')
          if (turnStatus === 'failed') {
            const turnError = asRecord(turn?.error)
            const message =
              readStringField(turnError, 'message') ?? 'Codex turn failed'
            reject(new Error(message))
            return
          }
          resolve()
        } else if (
          notification.method === 'turn/error' ||
          notification.method === 'thread/error'
        ) {
          stopWatching()
          const params = asRecord(notification.params)
          const message =
            readStringField(params, 'message') ??
            readStringField(params, 'error') ??
            'Codex turn failed'
          reject(new Error(message))
        }
      }

      const onClosed = (reason: string) => {
        stopWatching()
        if (options.abortController.signal.aborted) {
          resolve()
        } else {
          reject(new Error(`Codex app-server closed: ${reason}`))
        }
      }
      // A shared process is interrupted, not killed, so 'closed' may never come.
      const onTurnAbort = () => {
        stopWatching()
        resolve()
      }

      activeClient.on('notification', onTurnNotification)
      activeClient.once('closed', onClosed)
      options.abortController.signal.addEventListener('abort', onTurnAbort, { once: true })
    })
    // Guard against unhandled rejection if turn/start throws before we await
    turnCompletion.catch(() => {})

    state.activeTurnId = await startCodexTurn(
      activeClient,
      options,
      effectiveAccessLevel,
      state.threadId,
    )

    // Wait for turn completion
    await turnCompletion
    if (state.tokenUsage === undefined) {
      await Promise.race([
        state.tokenUsageSeen,
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ])
    }
    turnSucceeded = !isAbortSignalAborted(options.abortController.signal)
  } catch (err: unknown) {
    handleCodexExecutionError(options, err)
  } finally {
    await cleanupCodexExecution({
      options,
      client,
      lease,
      scratchDirectory,
      stderrMark,
      turnSucceeded,
      threadId: state.threadId,
      onAbort,
      onNotification,
      handleServerRequest,
    })
  }

  if (client === undefined && isAbortSignalAborted(options.abortController.signal)) {
    return { output: '', exitCode: -1 }
  }

  const error = codexEmptyOutputError(client, stderrMark, state.output)

  return {
    output: state.output,
    threadId: state.threadId,
    tokenUsage: state.tokenUsage,
    error,
  }
}
