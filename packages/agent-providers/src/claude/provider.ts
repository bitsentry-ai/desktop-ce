import type { ChildProcess } from 'child_process'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { z } from 'zod'
import { agentProvidersLogger as log } from '../logger.js'
import { getAgentProcessRuntime } from '../process/process-runtime.js'
import { terminateProcessTree, waitForProcessExit } from '../process/local-process.js'
import { createClaudeCodeSubscriptionEnv } from '../process/process-env.js'
import { createAssistantTextJoiner, type AssistantTextJoiner } from '../create-assistant-text-joiner.js'
import {
  buildWindowsCmdCommandLine,
  getWindowsCmdExecutable,
  isWindowsCmdShim,
} from '../process/windows-cmd.js'
import {
  asFiniteNumber,
  asRecord,
  asString,
  DEFAULT_ACCESS_LEVEL,
  getErrorMessage,
  resolveAccessLevel,
  type AccessLevel,
  type JsonObject,
  type ProviderDebugRecorder,
  type ProviderExecutionResult,
  type ProviderStreamDelta,
  type ProviderTokenUsage,
} from '../types.js'

export type ClaudeCodeAccessLevel = AccessLevel
export const DEFAULT_CLAUDE_CODE_ACCESS_LEVEL: ClaudeCodeAccessLevel = DEFAULT_ACCESS_LEVEL

export const claudeCodeEffortLevelSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])
export type ClaudeCodeEffortLevel = z.infer<typeof claudeCodeEffortLevelSchema>
type ClaudeCodePermissionMode = 'acceptEdits' | 'bypassPermissions' | 'plan' | 'default'
type ClaudeCodeSdkBeta = 'context-1m-2025-08-07'

const CLAUDE_ONE_M_CONTEXT_BETA: ClaudeCodeSdkBeta = 'context-1m-2025-08-07'
const CLAUDE_CLOSE_GRACE_MS = 2_000

export interface ClaudeCodeSpawnOptions {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

/** An MCP server entry the Claude Agent SDK accepts, such as the result of `createSdkMcpServer`. */
export interface ClaudeMcpServerConfig {
  type?: string
}

export interface ClaudeCodeQueryOptions {
  abortController: AbortController
  cwd?: string
  model?: string
  maxTurns: number
  effort?: ClaudeCodeEffortLevel
  thinking?: { type: 'adaptive'; display?: 'summarized' | 'omitted' } | { type: 'disabled' }
  pathToClaudeCodeExecutable: string
  settingSources: Array<'user' | 'project' | 'local'>
  includePartialMessages: boolean
  env: NodeJS.ProcessEnv
  permissionMode?: ClaudeCodePermissionMode
  allowDangerouslySkipPermissions?: boolean
  betas?: ClaudeCodeSdkBeta[]
  allowedTools?: string[]
  tools?: string[]
  skills?: string[]
  mcpServers?: Record<string, ClaudeMcpServerConfig>
  resume?: string
  systemPrompt?:
    | string
    | {
        type: 'preset'
        preset: 'claude_code'
        append?: string
      }
  spawnClaudeCodeProcess?: (options: ClaudeCodeSpawnOptions) => ChildProcess
}

export interface ClaudeSdkSession extends AsyncIterable<unknown> {
  getContextUsage(): Promise<{ totalTokens: number; maxTokens: number }>
  close(): void
  interrupt?: () => Promise<void>
  initializationResult?: () => Promise<JsonObject | undefined>
}

/** A user message in the Claude Agent SDK streaming input protocol. */
export interface ClaudePromptMessage {
  type: 'user'
  message: { role: 'user'; content: string }
  parent_tool_use_id: null
  /**
   * `"next"` joins the running turn at its next model call without aborting
   * active tool executions (never `"now"`).
   */
  priority?: 'next'
}

export type ClaudeSdkQuery = (params: {
  prompt: AsyncIterable<ClaudePromptMessage>
  options?: ClaudeCodeQueryOptions
}) => ClaudeSdkSession

export interface ClaudeCodeExecutionOptions {
  prompt: string
  binaryPath: string
  abortController: AbortController
  cwd?: string
  model?: string
  accessLevel?: ClaudeCodeAccessLevel
  maxTurns?: number
  /** Effort level forwarded to Claude Agent SDK (`ultrathink` maps to `max`). */
  effort?: string
  contextWindow?: string
  allowedTools?: string[]
  /** Optional MCP servers registered directly with the Claude Agent SDK. */
  mcpServers?: Record<string, ClaudeMcpServerConfig>
  /** When true, disables built-in CLI tools & skills so only `mcpServers` + `allowedTools` can run. */
  restrictToMcpTools?: boolean
  /** Optional Claude session ID to resume. */
  resumeSessionId?: string
  systemPrompt?: string
  /** Custom error message emitted when a restricted session hits a permission denial. */
  restrictedToolDeniedMessage?: string
  /** Optional custom environment builder (defaults to subscription-safe `createClaudeCodeSubscriptionEnv`). */
  env?: NodeJS.ProcessEnv
  /** Optional `CLAUDE_AGENT_SDK_CLIENT_APP` header value passed into the default subscription env. */
  clientApp?: string | null
  /** Optional custom SDK `query` loader (for callers bundling or mocking `@anthropic-ai/claude-agent-sdk`). */
  loadQuery?: () => Promise<ClaudeSdkQuery> | ClaudeSdkQuery
  onDelta?: (delta: ProviderStreamDelta) => void
  debug?: ProviderDebugRecorder
}

interface ClaudeCodeSessionState {
  output: string
  textJoiner: AssistantTextJoiner
  streamedOutput: boolean
  sessionId: string | undefined
  resumeCursor: unknown
  tokenUsage: ProviderTokenUsage | undefined
  lastAssistantTokenUsage: ProviderTokenUsage | undefined
  toolNamesById: Map<string, string>
}

export function normalizeClaudeEffort(effort: string | undefined): ClaudeCodeEffortLevel | undefined {
  if (effort === undefined) return undefined
  const normalized = effort.trim().toLowerCase()
  switch (normalized) {
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'max':
      return normalized
    case 'ultrathink':
      return 'max'
    default:
      return undefined
  }
}

function claudePromptMessage(text: string, priority?: 'next'): ClaudePromptMessage {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    ...(priority === undefined ? {} : { priority }),
  }
}

/**
 * Turn input stream: delivers the initial prompt, accepts mid-turn `priority: 'next'`
 * steers, and refuses steers once closed at turn completion.
 */
export interface ClaudePromptStream {
  messages: AsyncIterable<ClaudePromptMessage>
  steer: (text: string) => boolean
  push: (text: string, priority?: 'next') => boolean
  close: () => void
}

export function createClaudePromptStream(prompt: string): ClaudePromptStream {
  const pending: ClaudePromptMessage[] = [claudePromptMessage(prompt)]
  let closed = false
  let wake: (() => void) | undefined
  const push = (text: string, priority?: 'next'): boolean => {
    if (closed) return false
    pending.push(claudePromptMessage(text, priority))
    wake?.()
    return true
  }

  return {
    messages: {
      async *[Symbol.asyncIterator]() {
        const waitForNextMessage = (): Promise<void> =>
          new Promise<void>((resolve) => {
            wake = resolve
          })
        for (;;) {
          const next = pending.shift()
          if (next !== undefined) {
            yield next
            continue
          }
          if (closed) return
          await waitForNextMessage()
        }
      },
    },
    steer: (text) => push(text, 'next'),
    push,
    close: () => {
      closed = true
      wake?.()
    },
  }
}

/** The parts of a Claude Agent SDK `Query` this provider reads. */
export interface ClaudeAgentSdkQueryHandle extends AsyncIterable<unknown> {
  getContextUsage(): Promise<{ totalTokens: number; maxTokens: number }>
  close(): void
  interrupt(): Promise<void>
  initializationResult(): Promise<object>
}

/** Adapts the Claude Agent SDK's `query` function to the session shape this provider reads. */
export function adaptClaudeAgentSdkQuery(
  sdkQuery: (params: { prompt: never; options: never }) => ClaudeAgentSdkQueryHandle,
): ClaudeSdkQuery {
  return (params) => {
    const handle = sdkQuery({
      prompt: params.prompt as never,
      options: params.options as never,
    })
    return {
      [Symbol.asyncIterator]: () => handle[Symbol.asyncIterator](),
      getContextUsage: () => handle.getContextUsage(),
      close: () => {
        handle.close()
      },
      interrupt: () => handle.interrupt(),
      initializationResult: async () => asRecord(await handle.initializationResult()),
    }
  }
}

let testClaudeSdkQueryLoader: (() => Promise<ClaudeSdkQuery> | ClaudeSdkQuery) | undefined

export function __setLoadClaudeSdkQueryForTests(
  loader: (() => Promise<ClaudeSdkQuery> | ClaudeSdkQuery) | undefined,
): void {
  testClaudeSdkQueryLoader = loader
}

async function loadClaudeSdkQuery(
  customLoader?: () => Promise<ClaudeSdkQuery> | ClaudeSdkQuery,
): Promise<ClaudeSdkQuery> {
  if (testClaudeSdkQueryLoader !== undefined) {
    return testClaudeSdkQueryLoader()
  }
  if (customLoader !== undefined) {
    return customLoader()
  }

  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  return adaptClaudeAgentSdkQuery(sdk.query)
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.toLowerCase().trim())
}

function attachSubprocessTermination(child: ChildProcess, signal: AbortSignal | undefined): void {
  if (signal === undefined) return
  const abort = (): void => {
    void terminateProcessTree(child)
  }
  if (signal.aborted) {
    abort()
    return
  }
  signal.addEventListener('abort', abort, { once: true })
  child.once('close', () => {
    signal.removeEventListener('abort', abort)
  })
}

async function settleClaudeProcesses(children: Iterable<ChildProcess>): Promise<void> {
  await Promise.all(
    [...children].map(async (child) => {
      await waitForProcessExit(child, CLAUDE_CLOSE_GRACE_MS)
      const result = await terminateProcessTree(child)
      if (result.outcome === 'termination-unconfirmed') {
        log.warn(
          `[claude-code-provider] Unable to confirm process termination (pid=${String(result.pid)})`,
        )
      }
    }),
  )
}

function createClaudeCodeSpawner(
  wrapWindowsCmdShim: boolean,
  children: Set<ChildProcess>,
): (options: ClaudeCodeSpawnOptions) => ChildProcess {
  return (options: ClaudeCodeSpawnOptions): ChildProcess => {
    const env = options.env ?? process.env
    const debugStderr = isTruthyEnvFlag(env.DEBUG_CLAUDE_AGENT_SDK)
    const spawnOptions = {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', debugStderr ? 'pipe' : 'ignore'] as ['pipe', 'pipe', 'pipe' | 'ignore'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    }
    let command = options.command
    let args = options.args
    if (wrapWindowsCmdShim) {
      command = getWindowsCmdExecutable(env)
      args = ['/d', '/s', '/c', buildWindowsCmdCommandLine(options.command, options.args)]
    }
    const child = getAgentProcessRuntime().spawn(command, args, spawnOptions)
    if (child !== undefined && child !== null) {
      children.add(child)
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (text: string) => {
        log.info(`[claude-code-provider] stderr: ${text}`)
      })
      attachSubprocessTermination(child, options.signal)
    }
    return child
  }
}

export function resolveDefaultClaudeAllowedTools(
  accessLevel: ClaudeCodeAccessLevel,
): string[] | undefined {
  if (accessLevel === 'auto-accept-edits') {
    return ['Read', 'Glob', 'Grep', 'LS', 'Edit', 'Write']
  }
  return undefined
}

function resolveClaudePermissionMode(
  accessLevel: ClaudeCodeAccessLevel,
): ClaudeCodeQueryOptions['permissionMode'] {
  if (accessLevel === 'auto-accept-edits') return 'acceptEdits'
  if (accessLevel === 'full-access') return 'bypassPermissions'
  return undefined
}

function recordClaudeTextDelta(
  state: ClaudeCodeSessionState,
  text: string,
  accessLevel: ClaudeCodeAccessLevel,
  debug: ProviderDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  state.streamedOutput = true
  const joinedText = state.textJoiner.join(text)
  state.output += joinedText
  debug?.recordEvent('claude.delta_received', {
    provider: 'claude_code',
    accessLevel,
    sessionId: state.sessionId ?? null,
    deltaLength: text.length,
    accumulatedLength: state.output.length,
  })
  onDelta?.({ type: 'text', text: joinedText })
}

function handleAssistantContentBlock(
  block: JsonObject,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: ProviderDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  if (block.type === 'text' && typeof block.text === 'string') {
    if (state.streamedOutput) return
    state.textJoiner.startBlock()
    const joinedText = state.textJoiner.join(block.text)
    state.output += joinedText
    debug?.recordAnomaly('claude.assistant_block_without_stream_deltas', {
      provider: 'claude_code',
      accessLevel,
      sessionId: state.sessionId ?? null,
      deltaLength: block.text.length,
      accumulatedLength: state.output.length,
    })
    onDelta?.({ type: 'text', text: joinedText })
    return
  }
  if (block.type === 'tool_use') {
    const toolName = asString(block.name) ?? 'tool'
    const toolUseId = asString(block.id)
    if (toolUseId !== undefined) {
      state.toolNamesById.set(toolUseId, toolName)
    }
    onDelta?.({ type: 'tool_start', toolName, status: 'started' })
    return
  }
  if (block.type === 'tool_result') {
    const toolUseId = asString(block.tool_use_id)
    const toolName = toolUseId === undefined ? undefined : state.toolNamesById.get(toolUseId)
    onDelta?.({
      type: 'tool_end',
      ...(toolName === undefined ? {} : { toolName }),
      status: block.is_error === true ? 'failed' : 'completed',
    })
  }
}

function handleAssistantMessage(
  msg: JsonObject,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: ProviderDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const innerMessage = asRecord(msg.message)
  const content = innerMessage?.content
  if (Array.isArray(content)) {
    for (const block of content) {
      const blockRecord = asRecord(block)
      if (blockRecord !== undefined) {
        handleAssistantContentBlock(blockRecord, state, accessLevel, debug, onDelta)
      }
    }
  }
  applyTokenUsage(state, asRecord(innerMessage?.usage))
  if (state.tokenUsage?.contextTokens !== undefined) {
    state.lastAssistantTokenUsage = { ...state.tokenUsage }
  }

  const uuid = asString(msg.uuid)
  if (uuid !== undefined) {
    state.resumeCursor = { sessionId: state.sessionId, lastMessageUuid: uuid }
  }
}

/**
 * Claude Agent SDK delivers `tool_result` blocks inside `type: 'user'` messages
 * (not `assistant` messages). Correlating `tool_use_id` emits accurate `tool_end`
 * deltas for every executed tool call.
 */
function handleUserMessage(
  msg: JsonObject,
  state: ClaudeCodeSessionState,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const innerMessage = asRecord(msg.message)
  const content = innerMessage?.content
  if (!Array.isArray(content)) return

  for (const rawBlock of content) {
    const block = asRecord(rawBlock)
    if (block?.type !== 'tool_result') continue
    const toolUseId = asString(block.tool_use_id)
    const toolName = toolUseId === undefined ? undefined : state.toolNamesById.get(toolUseId)
    if (toolUseId !== undefined) state.toolNamesById.delete(toolUseId)
    onDelta?.({
      type: 'tool_end',
      ...(toolName === undefined ? {} : { toolName }),
      status: block.is_error === true ? 'failed' : 'completed',
    })
  }
}

function handleContentBlockStart(
  contentBlock: JsonObject | undefined,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: ProviderDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  if (contentBlock?.type !== 'text') return
  state.textJoiner.startBlock()
  if (typeof contentBlock.text === 'string' && contentBlock.text.length > 0) {
    recordClaudeTextDelta(state, contentBlock.text, accessLevel, debug, onDelta)
  }
}

function handleStreamEventMessage(
  msg: JsonObject,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: ProviderDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const event = asRecord(msg.event)
  if (event === undefined) return

  const eventType = asString(event.type)
  if (eventType === 'content_block_start') {
    handleContentBlockStart(asRecord(event.content_block ?? event.contentBlock), state, accessLevel, debug, onDelta)
    return
  }

  if (eventType === 'content_block_delta') {
    const delta = asRecord(event.delta)
    if (delta === undefined) return
    if (delta.type === 'text_delta' && typeof delta.text === 'string') {
      recordClaudeTextDelta(state, delta.text, accessLevel, debug, onDelta)
      return
    }
    if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      onDelta?.({ type: 'reasoning', text: delta.thinking })
    }
  }
}

function applyTokenUsage(
  state: ClaudeCodeSessionState,
  usage: JsonObject | undefined,
): void {
  const inputTokens = asFiniteNumber(usage?.input_tokens)
  const outputTokens = asFiniteNumber(usage?.output_tokens)
  const cacheCreationInputTokens = asFiniteNumber(usage?.cache_creation_input_tokens)
  const cacheReadInputTokens = asFiniteNumber(usage?.cache_read_input_tokens)

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheCreationInputTokens === undefined &&
    cacheReadInputTokens === undefined
  ) {
    return
  }

  const resolvedInput = inputTokens ?? 0
  const resolvedOutput = outputTokens ?? 0
  const resolvedCacheCreation = cacheCreationInputTokens ?? 0
  const resolvedCacheRead = cacheReadInputTokens ?? 0

  state.tokenUsage = {
    inputTokens: resolvedInput,
    outputTokens: resolvedOutput,
    contextTokens: resolvedInput + resolvedCacheCreation + resolvedCacheRead + resolvedOutput,
  }
}

function restoreLastAssistantTokenUsage(state: ClaudeCodeSessionState): void {
  if (state.lastAssistantTokenUsage?.contextTokens === undefined) return
  state.tokenUsage = {
    ...state.tokenUsage,
    ...state.lastAssistantTokenUsage,
  }
}

function extractResultErrorDetail(msg: JsonObject): string {
  const directError = asString(msg.error)
  if (directError !== undefined) return directError
  if (Array.isArray(msg.errors)) {
    const joined = msg.errors
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .join('; ')
    if (joined.length > 0) return joined
  }
  const resultText = asString(msg.result)
  if (resultText !== undefined) return resultText
  return 'unknown error'
}

function handleResultMessage(
  msg: JsonObject,
  state: ClaudeCodeSessionState,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const subtype = asString(msg.subtype)
  const terminalReason = asString(msg.terminal_reason)

  if (subtype === 'success') {
    // T3 Code finding: Claude CLI can emit subtype 'success' with `terminal_reason: 'api_error'` or `is_error: true`.
    if (terminalReason === 'api_error' || msg.is_error === true) {
      const detail = extractResultErrorDetail(msg)
      log.warn('[claude-code-provider] Query ended with terminal API error:', detail)
      onDelta?.({ type: 'status', status: 'failed' })
      throw new Error(`Claude Code error (${terminalReason ?? 'api_error'}): ${detail}`)
    }
    const resultOutput = asString(msg.result)
    if (resultOutput !== undefined && resultOutput.length > 0 && state.output.length === 0) {
      state.output = resultOutput
    }
    applyTokenUsage(state, asRecord(msg.usage))
    restoreLastAssistantTokenUsage(state)
    onDelta?.({ type: 'status', status: 'completed' })
    return
  }

  if (subtype !== undefined && subtype.startsWith('error')) {
    const errorMsg = extractResultErrorDetail(msg)
    log.warn('[claude-code-provider] Query error:', subtype, errorMsg)
    onDelta?.({ type: 'status', status: 'failed' })
    throw new Error(`Claude Code error (${subtype}): ${errorMsg}`)
  }
}

function handleSystemMessage(
  msg: JsonObject,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  if (msg.subtype !== 'status') return
  const body = asRecord(msg.body)
  if (typeof body?.message === 'string') {
    onDelta?.({ type: 'command_output', text: body.message })
  }
}

function handleRateLimitEvent(
  msg: JsonObject,
  debug: ProviderDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const info = asRecord(msg.rate_limit_info) ?? msg
  const status = asString(info.status)
  log.warn('[claude-code-provider] Rate limit event received', {
    status: status ?? 'unknown',
    resetsAt: info.resetsAt ?? null,
    rateLimitType: info.rateLimitType ?? null,
  })
  debug?.recordAnomaly('claude.rate_limit_event', {
    status: status ?? 'unknown',
    rateLimitType: info.rateLimitType ?? null,
  })
  if (status === 'rejected') {
    onDelta?.({
      type: 'command_output',
      text: 'Claude Code rate limit reached; waiting or retrying.',
    })
  }
}

function handleClaudeSessionMessage(
  message: unknown,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: ProviderDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const msg = asRecord(message)
  if (msg === undefined) return

  state.sessionId = state.sessionId ?? asString(msg.session_id)
  switch (msg.type) {
    case 'assistant':
      handleAssistantMessage(msg, state, accessLevel, debug, onDelta)
      break
    case 'user':
      handleUserMessage(msg, state, onDelta)
      break
    case 'stream_event':
      handleStreamEventMessage(msg, state, accessLevel, debug, onDelta)
      break
    case 'result':
      handleResultMessage(msg, state, onDelta)
      break
    case 'system':
      handleSystemMessage(msg, onDelta)
      break
    case 'rate_limit_event':
      handleRateLimitEvent(msg, debug, onDelta)
      break
    default:
      break
  }
}

function buildClaudeCodeQueryOptions(
  options: ClaudeCodeExecutionOptions,
  effectiveAccessLevel: ClaudeCodeAccessLevel,
  cwd: string,
  children: Set<ChildProcess>,
): ClaudeCodeQueryOptions {
  const resolvedTools = options.allowedTools ?? resolveDefaultClaudeAllowedTools(effectiveAccessLevel)
  const permissionMode = resolveClaudePermissionMode(effectiveAccessLevel)
  const shouldWrapWindowsCmdShim =
    process.platform === 'win32' && isWindowsCmdShim(options.binaryPath)
  const normalizedEffort = normalizeClaudeEffort(options.effort)

  const queryOptions: ClaudeCodeQueryOptions = {
    abortController: options.abortController,
    cwd,
    model: options.model,
    maxTurns: options.maxTurns ?? 8,
    pathToClaudeCodeExecutable: options.binaryPath,
    settingSources: [],
    includePartialMessages: true,
    // Force subscription-safe env so shell-level ANTHROPIC_API_KEY cannot silently bill API credits.
    env: options.env ?? createClaudeCodeSubscriptionEnv(process.env, { clientApp: options.clientApp }),
  }

  if (normalizedEffort !== undefined) {
    queryOptions.effort = normalizedEffort
    queryOptions.thinking = { type: 'adaptive', display: 'summarized' }
  }
  if (permissionMode !== undefined) {
    queryOptions.permissionMode = permissionMode
  }
  if (permissionMode === 'bypassPermissions') {
    queryOptions.allowDangerouslySkipPermissions = true
  }
  if (options.contextWindow?.trim().toLowerCase() === '1m') {
    queryOptions.betas = [CLAUDE_ONE_M_CONTEXT_BETA]
  }
  if (resolvedTools !== undefined) {
    queryOptions.allowedTools = resolvedTools
    if (resolvedTools.length === 0) {
      queryOptions.tools = []
    }
  }
  if (options.mcpServers !== undefined && Object.keys(options.mcpServers).length > 0) {
    queryOptions.mcpServers = options.mcpServers
  }
  if (options.restrictToMcpTools === true) {
    queryOptions.tools = []
    queryOptions.skills = []
  }
  if (options.resumeSessionId !== undefined && options.resumeSessionId.length > 0) {
    queryOptions.resume = options.resumeSessionId
  }
  if (options.systemPrompt !== undefined && options.systemPrompt.trim().length > 0) {
    queryOptions.systemPrompt = options.systemPrompt.trim()
  }

  queryOptions.spawnClaudeCodeProcess = createClaudeCodeSpawner(shouldWrapWindowsCmdShim, children)
  return queryOptions
}

function contextLimit(maxTokens: number, fallback: number | undefined): number | undefined {
  if (maxTokens > 0) return maxTokens
  return fallback
}

function applyContextUsage(
  state: ClaudeCodeSessionState,
  contextUsage: { totalTokens: number; maxTokens: number } | undefined,
): void {
  if (contextUsage === undefined) return
  if (contextUsage.totalTokens <= 0 && contextUsage.maxTokens <= 0) return

  const lastIterationTokenUsage = state.lastAssistantTokenUsage ?? state.tokenUsage
  state.tokenUsage = {
    inputTokens: lastIterationTokenUsage?.inputTokens ?? 0,
    outputTokens: lastIterationTokenUsage?.outputTokens ?? 0,
    contextTokens: lastIterationTokenUsage?.contextTokens ?? contextUsage.totalTokens,
    contextLimit: contextLimit(contextUsage.maxTokens, lastIterationTokenUsage?.contextLimit),
  }
  restoreLastAssistantTokenUsage(state)
}

async function updateClaudeContextUsage(
  session: ClaudeSdkSession,
  state: ClaudeCodeSessionState,
): Promise<void> {
  try {
    const contextUsage = await session.getContextUsage()
    applyContextUsage(state, contextUsage)
  } catch (err) {
    const message = getErrorMessage(err)
    if (!message.includes('ProcessTransport is not ready for writing')) {
      log.warn('[claude-code-provider] Failed to fetch context usage:', err)
    }
  }
}

async function inspectClaudeAccountPosture(session: ClaudeSdkSession): Promise<void> {
  if (typeof session.initializationResult !== 'function') return
  try {
    const init = await session.initializationResult()
    const account = asRecord(init?.account)
    if (account !== undefined) {
      log.info('[claude-code-provider] initialized account posture', {
        subscriptionType: asString(account.subscriptionType) ?? null,
        tokenSource: asString(account.tokenSource) ?? null,
        apiKeySource: asString(account.apiKeySource) ?? null,
      })
    }
  } catch {
    // Initialization metadata is optional; never block execution on it.
  }
}

function closeClaudeSession(session: ClaudeSdkSession): void {
  try {
    session.close()
  } catch {
    // Already closed or exited.
  }
}

function handleClaudeExecutionFailure(
  err: unknown,
  options: ClaudeCodeExecutionOptions,
): void {
  if (options.abortController.signal.aborted) {
    options.onDelta?.({ type: 'status', status: 'cancelled' })
    return
  }

  const message = getErrorMessage(err)
  if (
    options.restrictedToolDeniedMessage !== undefined &&
    /permission|not allowed|denied/i.test(message)
  ) {
    log.warn('[claude-code-provider] denied restricted tool attempt', { error: message })
    options.onDelta?.({ type: 'status', status: 'failed' })
    throw new Error(options.restrictedToolDeniedMessage, { cause: err })
  }

  log.error('[claude-code-provider] Stream error:', err)
  options.onDelta?.({ type: 'status', status: 'failed' })
  throw err
}

export async function executeClaudeCode(
  options: ClaudeCodeExecutionOptions,
): Promise<ProviderExecutionResult> {
  const effectiveAccessLevel = resolveAccessLevel(options.accessLevel, options.restrictToMcpTools === true)
  const query = await loadClaudeSdkQuery(options.loadQuery)
  const ownedScratchDirectory =
    options.cwd === undefined ? await mkdtemp(join(tmpdir(), 'bitsentry-claude-')) : undefined
  const workingDirectory = options.cwd ?? ownedScratchDirectory ?? tmpdir()
  const children = new Set<ChildProcess>()
  const queryOptions = buildClaudeCodeQueryOptions(
    options,
    effectiveAccessLevel,
    workingDirectory,
    children,
  )

  const state: ClaudeCodeSessionState = {
    output: '',
    textJoiner: createAssistantTextJoiner(),
    streamedOutput: false,
    sessionId: undefined,
    resumeCursor: undefined,
    tokenUsage: undefined,
    lastAssistantTokenUsage: undefined,
    toolNamesById: new Map<string, string>(),
  }

  options.onDelta?.({ type: 'status', status: 'started' })
  let session: ClaudeSdkSession | undefined
  const prompt = createClaudePromptStream(options.prompt)
  const endTurnInput = (): void => {
    prompt.close()
    options.onDelta?.({ type: 'steer_handle', steer: null })
  }

  try {
    session = query({ prompt: prompt.messages, options: queryOptions })
    void inspectClaudeAccountPosture(session)
    options.onDelta?.({
      type: 'steer_handle',
      steer: (text) => {
        if (!prompt.steer(text)) {
          return Promise.reject(new Error('The Claude Code turn already ended.'))
        }
        return Promise.resolve()
      },
    })

    for await (const message of session) {
      if (options.abortController.signal.aborted) break
      handleClaudeSessionMessage(
        message,
        state,
        effectiveAccessLevel,
        options.debug,
        options.onDelta,
      )
      if (asRecord(message)?.type === 'result') {
        endTurnInput()
      }
    }

    if (!options.abortController.signal.aborted) {
      await updateClaudeContextUsage(session, state)
    }
  } catch (err: unknown) {
    handleClaudeExecutionFailure(err, options)
  } finally {
    endTurnInput()
    if (session !== undefined) closeClaudeSession(session)
    await settleClaudeProcesses(children)
    if (ownedScratchDirectory !== undefined) {
      await rm(ownedScratchDirectory, { recursive: true, force: true })
    }
  }

  return {
    output: state.output,
    sessionId: state.sessionId,
    resumeCursor: state.resumeCursor,
    tokenUsage: state.tokenUsage,
  }
}
