import { mkdtemp, rm } from 'fs/promises'
import os from 'os'
import path from 'path'
import { agentProvidersLogger as log } from '../logger.js'
import {
  asRecord,
  asString,
  getErrorMessage,
  resolveAccessLevel,
  type AccessLevel,
  type JsonInputObject,
  type JsonObject,
  type ProviderDebugRecorder,
  type ProviderExecutionResult,
  type ProviderMcpEndpoint,
  type ProviderStreamDelta,
} from '../types.js'
import {
  CODEX_MCP_ELICITATION_METHOD,
  chooseCodexApprovalResponse,
  getCodexPolicies,
  isHostMcpToolApprovalElicitation,
  summarizeCodexMcpElicitation,
  type CodexMcpElicitationSummary,
  type CodexPolicies,
} from './approvals.js'
import type { CodexAppServerClient, CodexClientInfo, JsonRpcId } from './client.js'
import { borrowCodexAppServer, type PooledCodexAppServer } from './pool.js'
import type { ProcessLease } from '../process/process-pool.js'
import {
  CodexTurnTokenUsageTracker,
  type CodexUsageBreakdown,
} from './token-usage.js'

type TextStreamDelta = ProviderStreamDelta & { type: 'text'; text?: string }

const CODEX_MODELS_WITHOUT_REASONING_SUMMARIES = new Set(['gpt-5.3-codex-spark'])
const MAX_OUTPUT_LENGTH = 50_000
const MAX_TRACKED_THREAD_TOTALS = 128

const lastKnownThreadTotals = new Map<string, CodexUsageBreakdown>()

function rememberThreadTotal(threadId: string, total: CodexUsageBreakdown): void {
  lastKnownThreadTotals.delete(threadId)
  lastKnownThreadTotals.set(threadId, total)
  while (lastKnownThreadTotals.size > MAX_TRACKED_THREAD_TOTALS) {
    const oldest = lastKnownThreadTotals.keys().next().value
    if (oldest === undefined) break
    lastKnownThreadTotals.delete(oldest)
  }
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
  mcpEndpoint?: ProviderMcpEndpoint
  /** Name under which `mcpEndpoint` is registered in `thread/start` `mcp_servers` (default: 'bitsentry'). */
  hostMcpServerName?: string
  /** Predicate identifying allowed host MCP tool items for user-input auto-approval. */
  isAllowedHostMcpToolItem?: (item: JsonObject | undefined) => boolean
  /** Optional base instructions to inject when running in an isolated host-MCP session. */
  isolatedBaseInstructions?: string
  /** Optional Codex thread ID to resume via `thread/resume` instead of starting a new thread. */
  resumeThreadId?: string
  /** Optional client info advertised in `initialize`. */
  clientInfo?: CodexClientInfo
  onDelta?: (delta: ProviderStreamDelta) => void
  debug?: ProviderDebugRecorder
  systemPrompt?: string
}

function getCompletedAgentMessageText(item: JsonObject | undefined): string | undefined {
  if (item?.type !== 'agentMessage') return undefined
  return typeof item.text === 'string' ? item.text : asString(asRecord(item.message)?.text)
}

/** A shared app-server carries several threads; messages for other threads are not ours. */
function isForeignThreadMessage(params: unknown, threadId: string | undefined): boolean {
  const record = asRecord(params)
  const messageThreadId = asString(record?.threadId) ?? asString(asRecord(record?.thread)?.id)
  return messageThreadId !== undefined && messageThreadId !== threadId
}

export function codexStreamDeltasFromNotification(
  method: string,
  params: unknown,
): ProviderStreamDelta[] {
  const record = asRecord(params)
  const text = asString(record?.delta ?? record?.textDelta)
  if (text === undefined) return []
  if (method === 'item/agentMessage/delta') return [{ type: 'text', text }]
  if (method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta') {
    return [{ type: 'reasoning', text }]
  }
  if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
    return [{ type: 'command_output', text }]
  }
  return []
}

export function normalizeCodexExecutionError(err: unknown): Error {
  const message = getErrorMessage(err)
  const normalizedMessage = message.toLowerCase()
  const isConfigLoadError =
    message.includes('failed to load configuration:') && message.includes('config.toml')

  if (!isConfigLoadError) {
    if (
      /not supported when using codex with a chatgpt account|unsupported model|model .* (?:does not exist|not found|is not supported|unknown)/.test(
        normalizedMessage,
      )
    ) {
      return new Error(`Codex model unavailable: ${message}`, { cause: err })
    }
    if (
      /unauthori[sz]ed|forbidden|access denied|not authenticated|permission|entitlement/.test(
        normalizedMessage,
      )
    ) {
      return new Error(`Codex account access unauthorized: ${message}`, { cause: err })
    }
    if (err instanceof Error) return err
    return new Error(message)
  }

  let hint = 'Update your Codex config to use supported values.'
  if (message.includes('expected `fast` or `flex`')) {
    hint = 'Set `service_tier` in your Codex config to `flex` or `fast`.'
  }
  return new Error(`Codex configuration error: ${message}\n${hint}`, { cause: err })
}

function hasThreadUnloadDelayOverride(args: string[]): boolean {
  return args.some(
    (arg, index) => arg.startsWith('thread_unload_delay_secs=') && args[index - 1] === '-c',
  )
}

function buildProcessLaunchArgs(codexArgs: string[], accessLevel: AccessLevel): string[] {
  const args = [...codexArgs]
  if (accessLevel !== 'full-access') {
    for (const feature of ['shell_tool', 'unified_exec', 'apps', 'plugins']) args.push('-c', `features.${feature}=false`)
  }
  if (accessLevel === 'runbook-only') {
    args.push('-c', 'web_search="disabled"', '-c', 'features.view_image=false')
  }
  // Unload unsubscribed threads promptly so pooled app-server processes stay lean (T3 Code F2).
  if (!hasThreadUnloadDelayOverride(args)) {
    args.push('-c', 'thread_unload_delay_secs=0')
  }
  return args
}

interface CodexErrorNotice {
  message: string
  willRetry: boolean
}

function extractCodexErrorNotification(params: JsonObject | undefined): CodexErrorNotice {
  const errorObj = asRecord(params?.error)
  const baseMessage =
    asString(errorObj?.message) ??
    asString(params?.message) ??
    asString(params?.error) ??
    'Codex turn failed'
  const details = asString(errorObj?.additionalDetails)
  const message = details !== undefined ? `${baseMessage}: ${details}` : baseMessage
  return { message, willRetry: params?.willRetry === true }
}

/** Codex merges a thread's config into the user's, so their own MCP servers can only be switched off by name. */
async function disableUserMcpServers(client: CodexAppServerClient, cwd: string): Promise<JsonInputObject> {
  const response = asRecord(await client.sendRequest('config/read', { cwd, includeLayers: false }))
  const servers = asRecord(asRecord(response?.config)?.mcp_servers) ?? {}
  return Object.fromEntries(Object.keys(servers).map((name) => [name, { enabled: false }]))
}

function buildThreadConfig(options: {
  mcpEndpoint?: ProviderMcpEndpoint
  mcpServers?: JsonInputObject
  hostMcpServerName: string
  effort?: string
  model?: string
}): JsonInputObject | undefined {
  const config: JsonInputObject = {}
  if (options.mcpServers !== undefined) config.mcp_servers = options.mcpServers
  if (options.mcpEndpoint !== undefined) {
    config.include_permissions_instructions = false
    config.include_apps_instructions = false
    config.include_collaboration_mode_instructions = false
    config.project_doc_max_bytes = 0
    config.skills = { include_instructions: false }
    config.mcp_servers = {
      [options.hostMcpServerName]: {
        command: options.mcpEndpoint.command,
        args: options.mcpEndpoint.args,
        env: options.mcpEndpoint.env,
      },
    }
  }
  if (options.effort !== undefined && options.effort.length > 0) {
    config.model_reasoning_effort = options.effort
  }
  if (
    options.model !== undefined &&
    CODEX_MODELS_WITHOUT_REASONING_SUMMARIES.has(options.model)
  ) {
    config.model_reasoning_summary = 'none'
  }
  return Object.keys(config).length > 0 ? config : undefined
}

interface CodexThreadRequest {
  cwd: string
  model?: string
  resumeThreadId?: string
  threadConfig?: JsonInputObject
  baseInstructions?: string
}

interface CodexStartedThread {
  threadId: string | undefined
  resumed: boolean
  response?: JsonObject
}

function buildThreadPayload(params: CodexThreadRequest): JsonInputObject {
  const payload: JsonInputObject = { cwd: params.cwd }
  if (params.model !== undefined && params.model.length > 0) payload.model = params.model
  if (params.threadConfig !== undefined) payload.config = params.threadConfig
  if (params.baseInstructions !== undefined) {
    payload.baseInstructions = params.baseInstructions
    payload.developerInstructions = ''
  }
  return payload
}

async function startOrResumeCodexThread(
  client: CodexAppServerClient,
  params: CodexThreadRequest,
  onStartingNewThread: () => void,
): Promise<CodexStartedThread> {
  const basePayload = buildThreadPayload(params)

  if (params.resumeThreadId !== undefined && params.resumeThreadId.length > 0) {
    try {
      const resumed = asRecord(
        await client.sendRequest('thread/resume', {
          ...basePayload,
          threadId: params.resumeThreadId,
        }),
      )
      const resumedId = asString(asRecord(resumed?.thread)?.id) ?? asString(resumed?.threadId)
      if (resumedId !== undefined) {
        return { threadId: resumedId, resumed: true, response: resumed }
      }
    } catch (resumeError) {
      log.warn('[codex-provider] thread/resume failed; starting fresh thread', {
        resumeThreadId: params.resumeThreadId,
        error: getErrorMessage(resumeError),
      })
    }
  }

  onStartingNewThread()
  const started = asRecord(await client.sendRequest('thread/start', basePayload))
  return {
    threadId: asString(asRecord(started?.thread)?.id) ?? asString(started?.threadId),
    resumed: false,
    response: started,
  }
}

interface CodexTurnStartPayload {
  threadId: string | undefined
  input: Array<{ type: 'text'; text: string; text_elements: [] }>
  approvalPolicy: CodexPolicies['approvalPolicy']
  sandboxPolicy: CodexPolicies['sandboxPolicy']
  model?: string
  summary?: string
  effort?: string
}

function buildTurnStartPayload(params: {
  threadId: string | undefined
  prompt: string
  model?: string
  effort?: string
  accessLevel: AccessLevel
}): CodexTurnStartPayload {
  const policies = getCodexPolicies(params.accessLevel)
  const payload: CodexTurnStartPayload = {
    threadId: params.threadId,
    input: [{ type: 'text', text: params.prompt, text_elements: [] }],
    approvalPolicy: policies.approvalPolicy,
    sandboxPolicy: policies.sandboxPolicy,
  }
  if (params.model !== undefined && params.model.length > 0) {
    payload.model = params.model
    if (CODEX_MODELS_WITHOUT_REASONING_SUMMARIES.has(params.model)) {
      payload.summary = 'none'
    }
  }
  // P1 fix: top-level `effort` matches Codex V2TurnStartParams schema (never `model_params`).
  if (params.effort !== undefined && params.effort.length > 0) {
    payload.effort = params.effort
  }
  return payload
}


interface CodexTurnState {
  client: CodexAppServerClient | undefined
  stderrMark: number
  output: string
  threadId: string | undefined
  activeTurnId: string | undefined
  turnDispatched: boolean
  pendingAssistantMessageBreak: boolean
  resolveTokenUsageSeen: (() => void) | undefined
}

interface CodexTurnContext {
  options: CodexExecutionOptions
  accessLevel: AccessLevel
  hostMcpServerName: string
  usageTracker: CodexTurnTokenUsageTracker
  streamedAgentMessageIds: Set<string>
  allowedHostToolItemIds: Set<string>
  tokenUsageSeen: Promise<void>
  state: CodexTurnState
}

interface CodexNotification {
  method: string
  params: unknown
}

interface CodexServerRequest {
  id: JsonRpcId
  method: string
  params: unknown
}

type CodexNotificationHandler = (
  context: CodexTurnContext,
  method: string,
  params: JsonObject | undefined,
) => void

function createTurnContext(options: CodexExecutionOptions, accessLevel: AccessLevel): CodexTurnContext {
  const state: CodexTurnState = {
    client: undefined,
    stderrMark: 0,
    output: '',
    threadId: undefined,
    activeTurnId: undefined,
    turnDispatched: false,
    pendingAssistantMessageBreak: false,
    resolveTokenUsageSeen: undefined,
  }
  const tokenUsageSeen = new Promise<void>((resolve) => {
    state.resolveTokenUsageSeen = resolve
  })
  return {
    options,
    accessLevel,
    hostMcpServerName: options.hostMcpServerName ?? 'bitsentry',
    usageTracker: new CodexTurnTokenUsageTracker(),
    streamedAgentMessageIds: new Set<string>(),
    allowedHostToolItemIds: new Set<string>(),
    tokenUsageSeen,
    state,
  }
}

function appendAssistantText(context: CodexTurnContext, text: string): string {
  const state = context.state
  if (text.length === 0) return ''
  const needsBreak =
    state.pendingAssistantMessageBreak && state.output.trim().length > 0 && !/\s$/.test(state.output)
  state.pendingAssistantMessageBreak = false
  const nextText = needsBreak ? `\n\n${text}` : text
  state.output += nextText
  if (state.output.length > MAX_OUTPUT_LENGTH) state.output = state.output.slice(0, MAX_OUTPUT_LENGTH)
  return nextText
}

function handleThreadStarted(context: CodexTurnContext, _method: string, params: JsonObject | undefined): void {
  context.state.threadId =
    context.state.threadId ?? asString(asRecord(params?.thread)?.id) ?? asString(params?.threadId)
}

function handleTurnStarted(context: CodexTurnContext, _method: string, params: JsonObject | undefined): void {
  context.state.activeTurnId = asString(asRecord(params?.turn)?.id) ?? asString(params?.turnId)
  context.options.onDelta?.({ type: 'status', status: 'started' })
}

function handleTokenUsageUpdated(
  context: CodexTurnContext,
  _method: string,
  params: JsonObject | undefined,
): void {
  if (!context.state.turnDispatched) {
    context.usageTracker.captureBaselineFromPayload(params)
    return
  }
  const nextTokenUsage = context.usageTracker.update(params)
  if (nextTokenUsage === undefined) return
  context.options.onDelta?.({ type: 'token_usage', tokenUsage: nextTokenUsage })
  context.state.resolveTokenUsageSeen?.()
  context.state.resolveTokenUsageSeen = undefined
}

function handleAgentMessageDelta(
  context: CodexTurnContext,
  method: string,
  params: JsonObject | undefined,
): void {
  const state = context.state
  const itemId = asString(params?.itemId)
  if (itemId !== undefined) context.streamedAgentMessageIds.add(itemId)
  const textDelta = codexStreamDeltasFromNotification(method, params).find(
    (delta): delta is TextStreamDelta => delta.type === 'text',
  )
  const text = textDelta?.text
  if (text === undefined || text.length === 0 || state.output.length >= MAX_OUTPUT_LENGTH) return
  const emittedText = appendAssistantText(context, text)
  context.options.debug?.recordEvent('codex.delta_received', {
    provider: 'codex',
    accessLevel: context.accessLevel,
    threadId: state.threadId ?? null,
    turnId: state.activeTurnId ?? null,
    deltaKind: 'text',
    deltaLength: text.length,
    accumulatedLength: state.output.length,
  })
  if (emittedText.length > 0) {
    context.options.onDelta?.({ type: 'text', text: emittedText })
  }
}

function shouldAppendCompletedText(context: CodexTurnContext, itemId: string | undefined): boolean {
  if (itemId === undefined) return context.state.output.length === 0
  return !context.streamedAgentMessageIds.has(itemId)
}

function handleItemCompleted(context: CodexTurnContext, _method: string, params: JsonObject | undefined): void {
  const item = asRecord(params?.item)
  const finalText = getCompletedAgentMessageText(item)
  const itemId = asString(item?.id) ?? asString(params?.itemId)
  if (finalText === undefined || !shouldAppendCompletedText(context, itemId)) return
  const emittedText = appendAssistantText(context, finalText)
  context.options.debug?.recordAnomaly('codex.completed_without_stream_deltas', {
    provider: 'codex',
    accessLevel: context.accessLevel,
    threadId: context.state.threadId ?? null,
    turnId: context.state.activeTurnId ?? null,
    finalTextLength: emittedText.length,
  })
  if (emittedText.length > 0) {
    context.options.onDelta?.({ type: 'text', text: emittedText })
  }
}

function handleItemStarted(context: CodexTurnContext, _method: string, params: JsonObject | undefined): void {
  const item = asRecord(params?.item)
  const itemId = asString(item?.id)
  if (itemId !== undefined && context.options.isAllowedHostMcpToolItem?.(item) === true) {
    context.allowedHostToolItemIds.add(itemId)
  }
  if (asString(item?.type) === 'agentMessage' && context.state.output.trim().length > 0) {
    context.state.pendingAssistantMessageBreak = true
  }
}

function forwardStreamDeltas(context: CodexTurnContext, method: string, params: JsonObject | undefined): void {
  for (const delta of codexStreamDeltasFromNotification(method, params)) {
    context.options.onDelta?.(delta)
  }
}

function handleTurnCompleted(context: CodexTurnContext): void {
  context.state.activeTurnId = undefined
  context.options.onDelta?.({ type: 'status', status: 'completed' })
}

function markTurnFailed(context: CodexTurnContext): void {
  context.state.activeTurnId = undefined
  context.options.onDelta?.({ type: 'status', status: 'failed' })
}

function handleErrorNotification(
  context: CodexTurnContext,
  _method: string,
  params: JsonObject | undefined,
): void {
  const { message, willRetry } = extractCodexErrorNotification(params)
  if (willRetry) {
    log.warn('[codex-provider] Transient Codex error (will retry):', message)
    return
  }
  log.warn('[codex-provider] Terminal Codex error notification:', message)
  markTurnFailed(context)
}

function handleTurnError(context: CodexTurnContext, _method: string, params: JsonObject | undefined): void {
  log.warn('[codex-provider] Turn/thread error:', asString(params?.message) ?? asString(params?.error))
  markTurnFailed(context)
}

const NOTIFICATION_HANDLERS = new Map<string, CodexNotificationHandler>([
  ['thread/started', handleThreadStarted],
  ['turn/started', handleTurnStarted],
  ['thread/tokenUsage/updated', handleTokenUsageUpdated],
  ['item/agentMessage/delta', handleAgentMessageDelta],
  ['item/completed', handleItemCompleted],
  ['item/started', handleItemStarted],
  ['item/reasoning/textDelta', forwardStreamDeltas],
  ['item/reasoning/summaryTextDelta', forwardStreamDeltas],
  ['item/commandExecution/outputDelta', forwardStreamDeltas],
  ['item/commandExecution/terminalInteraction', forwardStreamDeltas],
  ['item/fileChange/outputDelta', forwardStreamDeltas],
  ['turn/completed', handleTurnCompleted],
  ['thread/completed', handleTurnCompleted],
  ['error', handleErrorNotification],
  ['turn/error', handleTurnError],
  ['thread/error', handleTurnError],
])

function dispatchNotification(context: CodexTurnContext, notification: CodexNotification): void {
  if (isForeignThreadMessage(notification.params, context.state.threadId)) return
  NOTIFICATION_HANDLERS.get(notification.method)?.(
    context,
    notification.method,
    asRecord(notification.params),
  )
}

interface CodexElicitationLogFields {
  elicitation: CodexMcpElicitationSummary & { serverScopedHostApproval: boolean }
}

function describeElicitation(
  context: CodexTurnContext,
  request: CodexServerRequest,
): CodexElicitationLogFields | undefined {
  if (request.method !== CODEX_MCP_ELICITATION_METHOD) return undefined
  return {
    elicitation: {
      ...summarizeCodexMcpElicitation(request.params),
      serverScopedHostApproval: isHostMcpToolApprovalElicitation(
        request.params,
        context.hostMcpServerName,
      ),
    },
  }
}

function respondToServerRequest(context: CodexTurnContext, request: CodexServerRequest): void {
  const client = context.state.client
  if (client === undefined || isForeignThreadMessage(request.params, context.state.threadId)) return
  const itemId = asString(asRecord(request.params)?.itemId)
  const decision = chooseCodexApprovalResponse(
    request.method,
    request.params,
    context.accessLevel,
    itemId !== undefined && context.allowedHostToolItemIds.has(itemId),
    context.hostMcpServerName,
  )
  const agentSessionId = context.options.mcpEndpoint?.agentSessionId ?? 'unknown'
  if (decision === undefined) {
    const elicitation = request.method === CODEX_MCP_ELICITATION_METHOD ? summarizeCodexMcpElicitation(request.params) : undefined
    log.info('[codex-provider] approval decision', {
      agentSessionId,
      method: request.method,
      choice: 'deny',
      ...(elicitation === undefined ? {} : { elicitation }),
    })
    client.respondToServerRequestError(request.id, 'Method not supported')
    return
  }

  log.info('[codex-provider] approval decision', {
    agentSessionId,
    method: request.method,
    choice: decision.choice,
    itemId: itemId ?? null,
    responsePayloadKeys: Object.keys(decision.result).sort(),
    ...describeElicitation(context, request),
  })
  client.respondToServerRequest(request.id, decision.result)
}

type TurnOutcome = { kind: 'completed' } | { kind: 'failed'; error: Error }

function turnOutcomeFromNotification(notification: CodexNotification): TurnOutcome | undefined {
  const params = asRecord(notification.params)
  switch (notification.method) {
    case 'turn/completed':
    case 'thread/completed': {
      const turn = asRecord(params?.turn)
      if (asString(turn?.status) !== 'failed') return { kind: 'completed' }
      return { kind: 'failed', error: new Error(asString(asRecord(turn?.error)?.message) ?? 'Codex turn failed') }
    }
    case 'error': {
      const { message, willRetry } = extractCodexErrorNotification(params)
      return willRetry ? undefined : { kind: 'failed', error: new Error(message) }
    }
    case 'turn/error':
    case 'thread/error':
      return {
        kind: 'failed',
        error: new Error(asString(params?.message) ?? asString(params?.error) ?? 'Codex turn failed'),
      }
    default:
      return undefined
  }
}

function watchTurnCompletion(context: CodexTurnContext, client: CodexAppServerClient): Promise<void> {
  const signal = context.options.abortController.signal
  return new Promise<void>((resolve, reject) => {
    const stopWatching = (): void => {
      client.removeListener('notification', onTurnNotification)
      client.removeListener('closed', onClosed)
      signal.removeEventListener('abort', onTurnAbort)
    }

    const onTurnNotification = (notification: CodexNotification): void => {
      if (isForeignThreadMessage(notification.params, context.state.threadId)) return
      const outcome = turnOutcomeFromNotification(notification)
      if (outcome === undefined) return
      stopWatching()
      if (outcome.kind === 'failed') {
        reject(outcome.error)
        return
      }
      resolve()
    }

    const onClosed = (reason: string): void => {
      stopWatching()
      if (signal.aborted) {
        resolve()
        return
      }
      reject(new Error(`Codex app-server closed: ${reason}`))
    }

    const onTurnAbort = (): void => {
      stopWatching()
      resolve()
    }

    client.on('notification', onTurnNotification)
    client.once('closed', onClosed)
    signal.addEventListener('abort', onTurnAbort, { once: true })
  })
}

function buildTurnPrompt(options: CodexExecutionOptions): string {
  if (options.mcpEndpoint !== undefined) return options.prompt
  if (options.systemPrompt === undefined || options.systemPrompt.trim().length === 0) return options.prompt
  return [options.systemPrompt, options.prompt].join('\n\n')
}

function applyResumedThreadBaseline(context: CodexTurnContext, startedThread: CodexStartedThread): void {
  const tracker = context.usageTracker
  const capturedFromResponse = tracker.captureBaselineFromPayload(startedThread.response)
  const threadId = context.state.threadId
  if (!capturedFromResponse && !tracker.hasBaseline && threadId !== undefined) {
    const priorTotal = lastKnownThreadTotals.get(threadId)
    if (priorTotal !== undefined) tracker.setBaseline(priorTotal)
  }
  tracker.enableResumedBaselineInference()
}

async function openCodexThread(
  context: CodexTurnContext,
  client: CodexAppServerClient,
  cwd: string,
  effort: string | undefined,
): Promise<void> {
  const { options, state } = context
  const resumeThreadId = options.resumeThreadId
  if (resumeThreadId !== undefined && resumeThreadId.length > 0) {
    state.threadId = resumeThreadId
  }
  const startedThread = await startOrResumeCodexThread(
    client,
    {
      cwd,
      model: options.model,
      resumeThreadId,
      threadConfig: buildThreadConfig({
        mcpEndpoint: options.mcpEndpoint,
        mcpServers: context.accessLevel === 'auto-accept-edits' ? await disableUserMcpServers(client, cwd) : undefined,
        hostMcpServerName: context.hostMcpServerName,
        effort,
        model: options.model,
      }),
      baseInstructions: options.isolatedBaseInstructions,
    },
    () => {
      state.threadId = undefined
      context.usageTracker.reset()
    },
  )
  state.threadId = startedThread.threadId ?? state.threadId
  if (startedThread.resumed) applyResumedThreadBaseline(context, startedThread)
}

function offerSteerHandle(context: CodexTurnContext, client: CodexAppServerClient): void {
  const { threadId, activeTurnId } = context.state
  if (threadId === undefined || activeTurnId === undefined) return
  context.options.onDelta?.({
    type: 'steer_handle',
    steer: async (text) => {
      await client.sendRequest('turn/steer', {
        threadId,
        expectedTurnId: activeTurnId,
        input: [{ type: 'text', text, text_elements: [] }],
      })
    },
  })
}

async function waitBrieflyForTokenUsage(context: CodexTurnContext): Promise<void> {
  if (context.usageTracker.current !== undefined) return
  await Promise.race([
    context.tokenUsageSeen,
    new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
  ])
}

async function runCodexTurn(
  context: CodexTurnContext,
  lease: ProcessLease<PooledCodexAppServer>,
  cwd: string,
  listeners: CodexClientListeners,
): Promise<boolean> {
  const { options, state } = context
  options.onDelta?.({ type: 'status', status: 'started' })

  const client = (await lease.ready).client
  state.client = client
  state.stderrMark = client.stderrMark()
  client.on('notification', listeners.onNotification)
  client.on('serverRequest', listeners.onServerRequest)

  const rawEffort = options.traitValues?.effort
  const effort = typeof rawEffort === 'string' && rawEffort.length > 0 ? rawEffort : undefined
  await openCodexThread(context, client, cwd, effort)

  if (options.abortController.signal.aborted) {
    throw new Error('Codex turn cancelled before it started')
  }

  const turnCompletion = watchTurnCompletion(context, client)
  turnCompletion.catch(() => {})

  state.turnDispatched = true
  const turnResult = asRecord(
    await client.sendRequest(
      'turn/start',
      buildTurnStartPayload({
        threadId: state.threadId,
        prompt: buildTurnPrompt(options),
        model: options.model,
        effort,
        accessLevel: context.accessLevel,
      }),
    ),
  )
  state.activeTurnId = asString(asRecord(turnResult?.turn)?.id) ?? asString(turnResult?.turnId)
  offerSteerHandle(context, client)

  await turnCompletion
  await waitBrieflyForTokenUsage(context)
  return !options.abortController.signal.aborted
}

interface CodexClientListeners {
  onNotification: (notification: CodexNotification) => void
  onServerRequest: (request: CodexServerRequest) => void
}

function reportTurnFailure(context: CodexTurnContext, err: unknown): void {
  if (context.options.abortController.signal.aborted) {
    context.options.onDelta?.({ type: 'status', status: 'cancelled' })
    return
  }
  const normalizedError = normalizeCodexExecutionError(err)
  log.error('[codex-provider] Execution error:', normalizedError)
  context.options.onDelta?.({ type: 'status', status: 'failed' })
  throw normalizedError
}

async function finishCodexTurn(
  context: CodexTurnContext,
  lease: ProcessLease<PooledCodexAppServer>,
  listeners: CodexClientListeners,
  turnSucceeded: boolean,
): Promise<void> {
  const { options, state } = context
  const client = state.client
  options.onDelta?.({ type: 'steer_handle', steer: null })
  client?.removeListener('notification', listeners.onNotification)
  client?.removeListener('serverRequest', listeners.onServerRequest)
  const stderrTail = client?.getStderrTail(state.stderrMark).trim() ?? ''
  if (stderrTail.length > 0) {
    log.warn('[codex-provider] subprocess stderr tail', {
      agentSessionId: options.mcpEndpoint?.agentSessionId ?? 'unknown',
      stderrTail,
    })
  }
  const latestTotal = context.usageTracker.latestTotal
  if (state.threadId !== undefined && latestTotal !== undefined) {
    rememberThreadTotal(state.threadId, latestTotal)
  }
  if (turnSucceeded && state.threadId !== undefined) {
    client?.sendRequest('thread/unsubscribe', { threadId: state.threadId }).catch(() => {})
  } else {
    lease.retire()
  }
  await lease.release()
}

function buildCodexResult(context: CodexTurnContext): ProviderExecutionResult {
  const { state } = context
  if (state.client === undefined && context.options.abortController.signal.aborted) {
    return { output: '', exitCode: -1 }
  }
  let error: string | undefined
  if (state.output.trim().length === 0) {
    const stderrTail = state.client?.getStderrTail(state.stderrMark).trim() ?? ''
    if (stderrTail.length > 0) error = stderrTail
  }
  return {
    output: state.output,
    threadId: state.threadId,
    tokenUsage: context.usageTracker.current,
    error,
  }
}

export async function executeCodex(
  options: CodexExecutionOptions,
): Promise<ProviderExecutionResult> {
  const accessLevel = resolveAccessLevel(options.accessLevel, options.mcpEndpoint !== undefined)
  let scratchDirectory: string | undefined
  if (options.cwd === undefined && accessLevel !== 'full-access') {
    scratchDirectory = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-codex-'))
  }
  const cwd = options.cwd ?? scratchDirectory ?? os.tmpdir()
  const launchArgs = buildProcessLaunchArgs(options.codexArgs ?? [], accessLevel)
  if (options.abortController.signal.aborted) {
    if (scratchDirectory !== undefined) await rm(scratchDirectory, { recursive: true, force: true })
    return { output: '', exitCode: -1 }
  }

  const lease = borrowCodexAppServer({
    binaryPath: options.binaryPath,
    cwd: options.cwd ?? os.tmpdir(),
    args: launchArgs.length > 0 ? launchArgs : undefined,
    isolatedSessionId: options.mcpEndpoint?.agentSessionId,
    clientInfo: options.clientInfo,
  })
  const context = createTurnContext(options, accessLevel)
  const listeners: CodexClientListeners = {
    onNotification: (notification) => {
      dispatchNotification(context, notification)
    },
    onServerRequest: (request) => {
      respondToServerRequest(context, request)
    },
  }
  const onAbort = (): void => {
    const { client, threadId, activeTurnId } = context.state
    if (client !== undefined && threadId !== undefined && activeTurnId !== undefined) {
      client.sendRequest('turn/interrupt', { threadId, turnId: activeTurnId }).catch(() => {})
    }
    lease.abort()
  }
  options.abortController.signal.addEventListener('abort', onAbort, { once: true })

  let turnSucceeded = false
  try {
    turnSucceeded = await runCodexTurn(context, lease, cwd, listeners)
  } catch (err: unknown) {
    reportTurnFailure(context, err)
  } finally {
    options.abortController.signal.removeEventListener('abort', onAbort)
    await finishCodexTurn(context, lease, listeners, turnSucceeded)
    if (scratchDirectory !== undefined) await rm(scratchDirectory, { recursive: true, force: true })
  }

  return buildCodexResult(context)
}
