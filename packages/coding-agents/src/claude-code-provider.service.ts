import type { JsonObject } from './json.types.js'
import type { ZodRawShape } from 'zod'
import type { McpSdkServerConfigWithInstance, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { getCodingAgentsProcessRuntime } from './process-runtime.js'
import type { ChildProcess } from 'child_process'
import { createClaudeCodeSubscriptionEnv } from './createClaudeCodeSubscriptionEnv.js'
import { createHostToolCore } from './createHostToolCore.js'
import { codingAgentsLogger as log } from './logger.js'
import type { LocalAiExecutionResult, LocalAiStreamDelta } from './types.js'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getHostTools,
  type HostToolContext,
} from '@bitsentry-ce/core/features/agent-runtime'
import { HOST_MCP_SERVER_NAME } from './host-mcp-server.service.js'
import { buildRunbookOnlyScope, scopeOptionsFor } from './runbook-only-scope.js'
import {
  buildWindowsCmdCommandLine,
  getWindowsCmdExecutable,
  isWindowsCmdShim,
} from './windows-cmd.js'
import { terminateProcessTree, waitForProcessExit } from '@bitsentry-ce/core/features/agent-runtime/shared/local-process'
import type { CodingAgentsDebugRecorder } from './coding-agents-debug-recorder.js'
import { asNumber, asRecord, asString, attachUtf8DataListener } from './subprocess-stream.js'
import { z } from "zod";

export const claudeCodeAccessLevelSchema = z.enum([
  "auto-accept-edits",
  "full-access",
]);

export type ClaudeCodeAccessLevel = z.infer<typeof claudeCodeAccessLevelSchema>

export const DEFAULT_CLAUDE_CODE_ACCESS_LEVEL: ClaudeCodeAccessLevel = 'auto-accept-edits'

export interface ClaudeCodeExecutionOptions {
  prompt: string
  binaryPath: string
  abortController: AbortController
  cwd?: string
  model?: string
  accessLevel?: ClaudeCodeAccessLevel
  maxTurns?: number
  contextWindow?: string
  allowedTools?: string[]
  hostToolContext?: HostToolContext
  systemPrompt?: string
  onDelta?: (delta: LocalAiStreamDelta) => void
  debug?: CodingAgentsDebugRecorder
}

type ClaudeCodePermissionMode = 'acceptEdits' | 'bypassPermissions'
type ClaudeCodeSdkBeta = 'context-1m-2025-08-07'

interface ClaudeCodeSpawnOptions {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

type ClaudeCodeSpawnedProcess = ChildProcess

export interface ClaudeCodeQueryOptions {
  abortController: AbortController
  cwd?: string
  model?: string
  maxTurns: number
  pathToClaudeCodeExecutable: string
  settingSources: Array<'user' | 'project' | 'local'>
  includePartialMessages: boolean
  env: NodeJS.ProcessEnv
  permissionMode?: ClaudeCodePermissionMode
  allowDangerouslySkipPermissions?: boolean
  betas?: ClaudeCodeSdkBeta[]
  allowedTools?: string[]
  disallowedTools?: string[]
  tools?: string[]
  skills?: string[]
  mcpServers?: { bitsentry?: McpSdkServerConfigWithInstance }
  systemPrompt?: string | {
    type: 'preset'
    preset: 'claude_code'
    append?: string
  }
  spawnClaudeCodeProcess?: (
    options: ClaudeCodeSpawnOptions,
  ) => ClaudeCodeSpawnedProcess
}

interface ClaudeCodeSessionState {
  output: string
  streamedOutput: boolean
  sessionId: string | undefined
  resumeCursor: unknown
  tokenUsage: LocalAiExecutionResult['tokenUsage']
  lastAssistantTokenUsage: LocalAiExecutionResult['tokenUsage']
}

export interface ClaudeSdkSession extends AsyncIterable<unknown> {
  getContextUsage(): Promise<{
    totalTokens: number
    maxTokens: number
  }>
  close(): void
}

/** A user message in the SDK's streaming input. */
export interface ClaudePromptMessage {
  type: 'user'
  message: { role: 'user'; content: string }
  parent_tool_use_id: null
  /**
   * "next" joins the running turn at its next model call without stopping it.
   * Never "now": that aborts the turn's running tool calls, which could cut a
   * runbook step off halfway.
   */
  priority?: 'next'
}

export type ClaudeSdkQuery = (params: {
  prompt: AsyncIterable<ClaudePromptMessage>
  options?: ClaudeCodeQueryOptions
}) => ClaudeSdkSession

function claudePromptMessage(text: string, priority?: 'next'): ClaudePromptMessage {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    ...(priority === undefined ? {} : { priority }),
  }
}

/**
 * The turn's input: the prompt, then any steers, until the turn's result
 * arrives. Closing it then ends the session, and refuses a later steer, which
 * would otherwise start a turn the runtime never asked for.
 */
export type ClaudePromptStream = {
  messages: AsyncIterable<ClaudePromptMessage>
  steer: (text: string) => boolean
  close: () => void
}

export function createClaudePromptStream(prompt: string): ClaudePromptStream {
  const pending: ClaudePromptMessage[] = [claudePromptMessage(prompt)]
  let closed = false
  let wake: (() => void) | undefined
  return {
    messages: {
      async *[Symbol.asyncIterator]() {
        const waitForNextMessage = () => new Promise<void>((resolve) => { wake = resolve })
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
    steer: (text) => {
      if (closed) return false
      pending.push(claudePromptMessage(text, 'next'))
      wake?.()
      return true
    },
    close: () => {
      closed = true
      wake?.()
    },
  }
}

let testClaudeSdkQueryLoader: (() => Promise<ClaudeSdkQuery> | ClaudeSdkQuery) | undefined
let testClaudeSdkMcpServerFactory: ClaudeSdkMcpServerFactory | undefined
const CLAUDE_ONE_M_CONTEXT_BETA: ClaudeCodeSdkBeta = 'context-1m-2025-08-07'
function buildClaudeRunbookOnlyScope(hostToolContext: HostToolContext | undefined): string {
  return buildRunbookOnlyScope(scopeOptionsFor(hostToolContext?.session))
}

export const CLAUDE_HOST_MCP_ALLOWED_TOOLS = getHostTools().map(
  (toolDefinition) => `mcp__${HOST_MCP_SERVER_NAME}__${toolDefinition.name}`,
)

export function __setLoadClaudeSdkQueryForTests(
  loader: (() => Promise<ClaudeSdkQuery> | ClaudeSdkQuery) | undefined,
): void {
  testClaudeSdkQueryLoader = loader
}

export function __setClaudeSdkMcpServerFactoryForTests(
  factory: ClaudeSdkMcpServerFactory | undefined,
): void {
  testClaudeSdkMcpServerFactory = factory
}

async function loadClaudeSdkQuery(): Promise<ClaudeSdkQuery> {
  if (testClaudeSdkQueryLoader !== undefined) {
    return await testClaudeSdkQueryLoader()
  }

  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  return (params) => sdk.query({
    prompt: params.prompt as never,
    options: params.options as never,
  })
}

export type ClaudeSdkMcpServerFactory = {
  createSdkMcpServer(options: {
    name: string
    version?: string
    tools?: SdkMcpToolDefinition[]
    alwaysLoad?: boolean
  }): McpSdkServerConfigWithInstance
  tool(
    name: string,
    description: string,
    inputSchema: ZodRawShape,
    handler: (args: JsonObject) => Promise<{
      content: Array<{ type: 'text'; text: string }>
      isError?: boolean
    }>,
  ): SdkMcpToolDefinition
}

function isClaudeSdkMcpServerFactory(value: unknown): value is ClaudeSdkMcpServerFactory {
  return value !== null && typeof value === 'object' &&
    'tool' in value && typeof value.tool === 'function' &&
    'createSdkMcpServer' in value && typeof value.createSdkMcpServer === 'function'
}

async function createClaudeHostMcpServer(context: HostToolContext): Promise<McpSdkServerConfigWithInstance> {
  const sdkModule: unknown = testClaudeSdkMcpServerFactory ?? await import('@anthropic-ai/claude-agent-sdk')
  if (!isClaudeSdkMcpServerFactory(sdkModule)) {
    throw new Error('The Claude Agent SDK does not provide its MCP server factory.')
  }
  const sdk = sdkModule
  const hostTools = createHostToolCore(context)
  const tools = hostTools.tools.map((hostTool) => sdk.tool(
    hostTool.name,
    hostTool.description,
    hostTools.inputSchemaFor(hostTool).shape,
    async (args) => await hostTools.call(hostTool.name, args),
  ))
  log.info('[claude-code-provider] configured host tools', {
    agentSessionId: context.session.id,
    toolNames: hostTools.tools.map((hostTool) => hostTool.name),
  })
  return sdk.createSdkMcpServer({
    name: HOST_MCP_SERVER_NAME,
    version: '1.0.0',
    tools,
    alwaysLoad: true,
  })
}

async function createNeutralClaudeScratchDirectory(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'bitsentry-claude-'))
}

// Matches the SDK's own grace between closing stdin and signalling the CLI.
const CLAUDE_BUILTIN_DISALLOWED_TOOLS = [
  'Bash',
  'BashOutput',
  'KillShell',
  'Read',
  'Edit',
  'MultiEdit',
  'Write',
  'Glob',
  'Grep',
  'LS',
  'WebFetch',
  'WebSearch',
  'NotebookRead',
  'NotebookEdit',
  'TodoWrite',
  'Skill',
  'SlashCommand',
  'Task',
  'Agent',
] as const

const CLAUDE_CLOSE_GRACE_MS = 2_000

function attachSubprocessTermination(child: ChildProcess, signal: AbortSignal | undefined): void {
  if (signal === undefined) return
  const abort = (): void => {
    void terminateProcessTree(child, { spawnProcess: getCodingAgentsProcessRuntime().spawn })
  }
  if (signal.aborted) {
    abort()
    return
  }
  signal.addEventListener('abort', abort, { once: true })
  child.once('close', () => { signal.removeEventListener('abort', abort) })
}

async function settleClaudeProcesses(children: Iterable<ChildProcess>): Promise<void> {
  await Promise.all([...children].map(async (child) => {
    await waitForProcessExit(child, CLAUDE_CLOSE_GRACE_MS)
    const result = await terminateProcessTree(child)
    if (result.outcome === 'termination-unconfirmed') {
      log.warn(`[claude-code-provider] Unable to confirm process termination (pid=${String(result.pid)})`)
    }
  }))
}

function resolveClaudePermissionMode(
  accessLevel: ClaudeCodeAccessLevel,
): ClaudeCodeQueryOptions['permissionMode'] {
  if (accessLevel === 'auto-accept-edits') return 'acceptEdits'
  if (accessLevel === 'full-access') return 'bypassPermissions'
  return undefined
}

// Same truthiness rule the SDK applies to DEBUG_CLAUDE_AGENT_SDK.
function isTruthyEnvFlag(value: string | undefined): boolean {
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.toLowerCase().trim())
}

/**
 * Spawns the Claude Code CLI ourselves (mirroring the SDK's default spawn) so
 * it leads its own POSIX process group and can be terminated as a tree.
 * Like the SDK, stderr is only piped (and logged) when
 * DEBUG_CLAUDE_AGENT_SDK is set; no `stderr` query callback is configured.
 */
function createClaudeCodeSpawner(
  wrapWindowsCmdShim: boolean,
  children: Set<ChildProcess>,
): (options: ClaudeCodeSpawnOptions) => ClaudeCodeSpawnedProcess {
  return (options: ClaudeCodeSpawnOptions): ClaudeCodeSpawnedProcess => {
    const env = options.env ?? process.env
    const debugStderr = isTruthyEnvFlag(env.DEBUG_CLAUDE_AGENT_SDK)
    const spawnOptions = {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', debugStderr ? 'pipe' : 'ignore'] as ['pipe', 'pipe', 'pipe' | 'ignore'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    }
    let child: ChildProcess
    if (wrapWindowsCmdShim) {
      child = getCodingAgentsProcessRuntime().spawn(getWindowsCmdExecutable(env), ['/d', '/s', '/c', buildWindowsCmdCommandLine(options.command, options.args)], spawnOptions)
    } else {
      child = getCodingAgentsProcessRuntime().spawn(options.command, options.args, spawnOptions)
    }
    children.add(child)
    attachUtf8DataListener(child.stderr, (text) => {
      log.info('[claude-code-provider] stderr', { text })
    })
    attachSubprocessTermination(child, options.signal)

    return child
  }
}

function resolveAllowedTools(accessLevel: ClaudeCodeAccessLevel): string[] | undefined {
  switch (accessLevel) {
    case 'auto-accept-edits':
      // Read + write tools, but no shell/command execution.
      return ['Read', 'Glob', 'Grep', 'LS', 'Edit', 'Write']
    case 'full-access':
      return undefined
  }
}

export function resolveClaudeAllowedTools(
  accessLevel: ClaudeCodeAccessLevel,
  includeHostTools: boolean,
  explicitlyAllowedTools?: string[],
): string[] | undefined {
  const allowedTools = explicitlyAllowedTools ?? resolveAllowedTools(accessLevel)
  return includeHostTools ? [...CLAUDE_HOST_MCP_ALLOWED_TOOLS] : allowedTools
}

export function resolveClaudeDisallowedTools(
  accessLevel: ClaudeCodeAccessLevel,
  includeHostTools: boolean,
): string[] | undefined {
  if (includeHostTools) {
    return [...CLAUDE_BUILTIN_DISALLOWED_TOOLS]
  }
  if (accessLevel === 'auto-accept-edits') {
    return ['Bash']
  }
  return undefined
}

function extractClaudeTextBlock(
  value: unknown,
): { type?: string; text?: string } | undefined {
  return asRecord(value)
}

function splitClaudeStreamText(text: string): string[] {
  if (text.length <= 8) {
    return Array.from(text)
  }

  const wordLikeChunks = text.match(/\S+\s*|\s+/g)
  if (wordLikeChunks === null || wordLikeChunks.length === 0) {
    return [text]
  }

  return wordLikeChunks
}

function emitTextProgressively(
  text: string,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  for (const piece of splitClaudeStreamText(text)) {
    onDelta?.({ type: 'text', text: piece })
  }
}

function recordClaudeTextDelta(
  state: ClaudeCodeSessionState,
  text: string,
  accessLevel: ClaudeCodeAccessLevel,
  debug: CodingAgentsDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  state.streamedOutput = true
  state.output += text
  debug?.recordEvent('claude.delta_received', {
    provider: 'claude_code',
    accessLevel,
    sessionId: state.sessionId ?? null,
    deltaLength: text.length,
    accumulatedLength: state.output.length,
  })
  emitTextProgressively(text, onDelta)
}

function handleAssistantTextBlock(
  state: ClaudeCodeSessionState,
  text: string,
  accessLevel: ClaudeCodeAccessLevel,
  debug: CodingAgentsDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  if (state.streamedOutput) {
    return
  }

  state.output += text
  debug?.recordAnomaly('claude.assistant_block_without_stream_deltas', {
    provider: 'claude_code',
    accessLevel,
    sessionId: state.sessionId ?? null,
    deltaLength: text.length,
    accumulatedLength: state.output.length,
  })
  emitTextProgressively(text, onDelta)
}

function handleAssistantContentBlock(
  block: JsonObject,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: CodingAgentsDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  if (block.type === 'text' && typeof block.text === 'string') {
    handleAssistantTextBlock(state, block.text, accessLevel, debug, onDelta)
    return
  }
  if (block.type === 'tool_use') {
    onDelta?.({
      type: 'tool_start',
      toolName: asString(block.name) ?? 'tool',
    })
    return
  }
  if (block.type === 'tool_result') {
    onDelta?.({ type: 'tool_end' })
  }
}

function handleAssistantMessage(
  msg: JsonObject,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: CodingAgentsDebugRecorder | undefined,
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
    state.resumeCursor = {
      sessionId: state.sessionId,
      lastMessageUuid: uuid,
    }
  }
}

function handleContentBlockStart(
  event: JsonObject,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: CodingAgentsDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const contentBlock = extractClaudeTextBlock(
    event.content_block ?? event.contentBlock,
  )
  if (
    contentBlock?.type === 'text' &&
    typeof contentBlock.text === 'string' &&
    contentBlock.text.length > 0
  ) {
    recordClaudeTextDelta(state, contentBlock.text, accessLevel, debug, onDelta)
  }
}

function handleContentBlockDelta(
  event: JsonObject,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: CodingAgentsDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const delta = asRecord(event.delta)
  if (delta === undefined) {
    return
  }
  if (delta.type === 'text_delta' && typeof delta.text === 'string') {
    recordClaudeTextDelta(state, delta.text, accessLevel, debug, onDelta)
    return
  }
  if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
    onDelta?.({ type: 'reasoning', text: delta.thinking })
  }
}

function handleStreamEventMessage(
  msg: JsonObject,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: CodingAgentsDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const event = asRecord(msg.event)
  if (event === undefined) {
    return
  }

  const eventType = asString(event.type)
  if (eventType === 'content_block_start') {
    handleContentBlockStart(event, state, accessLevel, debug, onDelta)
    return
  }
  if (eventType === 'content_block_delta') {
    handleContentBlockDelta(event, state, accessLevel, debug, onDelta)
  }
}

function applyTokenUsage(
  state: ClaudeCodeSessionState,
  usage: JsonObject | undefined,
): void {
  const tokenCounts = {
    inputTokens: asNumber(usage?.input_tokens),
    outputTokens: asNumber(usage?.output_tokens),
    cacheCreationInputTokens: asNumber(usage?.cache_creation_input_tokens),
    cacheReadInputTokens: asNumber(usage?.cache_read_input_tokens),
  }
  if (Object.values(tokenCounts).every((tokenCount) => tokenCount === undefined)) return

  const {
    inputTokens = 0,
    outputTokens = 0,
    cacheCreationInputTokens = 0,
    cacheReadInputTokens = 0,
  } = tokenCounts

  state.tokenUsage = {
    inputTokens,
    outputTokens,
    contextTokens:
      inputTokens + cacheCreationInputTokens + cacheReadInputTokens + outputTokens,
  }
}

function handleResultMessage(
  msg: JsonObject,
  state: ClaudeCodeSessionState,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const subtype = asString(msg.subtype)
  if (subtype === 'success') {
    handleSuccessResultMessage(msg, state, onDelta)
    return
  }

  if (subtype !== undefined && subtype.startsWith('error')) {
    handleErrorResultMessage(subtype, msg, onDelta)
  }
}

function handleSuccessResultMessage(
  msg: JsonObject,
  state: ClaudeCodeSessionState,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const resultOutput = asString(msg.result)
  if (resultOutput !== undefined && resultOutput.length > 0 && state.output.length === 0) {
    state.output = resultOutput
  }
  applyTokenUsage(state, asRecord(msg.usage))
  restoreLastAssistantTokenUsage(state)
  onDelta?.({ type: 'status', status: 'completed' })
}

function handleErrorResultMessage(
  subtype: string,
  msg: JsonObject,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const errorMsg = asString(msg.error)
  log.warn('[claude-code-provider] Query error:', subtype, errorMsg)
  onDelta?.({ type: 'status', status: 'failed' })
  throw new Error(`Claude Code error (${subtype}): ${errorMsg ?? 'unknown error'}`)
}

function handleSystemMessage(
  msg: JsonObject,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  if (msg.subtype !== 'status') {
    return
  }

  const body = asRecord(msg.body)
  if (typeof body?.message === 'string') {
    onDelta?.({ type: 'command_output', text: body.message })
  }
}

function handleClaudeSessionMessage(
  message: unknown,
  state: ClaudeCodeSessionState,
  accessLevel: ClaudeCodeAccessLevel,
  debug: CodingAgentsDebugRecorder | undefined,
  onDelta: ClaudeCodeExecutionOptions['onDelta'],
): void {
  const msg = asRecord(message)
  if (msg === undefined) {
    return
  }

  state.sessionId = state.sessionId ?? asString(msg.session_id)
  switch (msg.type) {
    case 'assistant':
      handleAssistantMessage(msg, state, accessLevel, debug, onDelta)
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
    default:
      break
  }
}

function resolveClaudeMaxTurns(
  accessLevel: ClaudeCodeAccessLevel,
  requestedMaxTurns: number | undefined,
): number {
  return requestedMaxTurns ?? 8
}

function buildClaudeCodeQueryOptions(
  options: ClaudeCodeExecutionOptions,
  effectiveAccessLevel: ClaudeCodeAccessLevel,
  cwd: string,
  mcpServer: McpSdkServerConfigWithInstance | undefined,
  children: Set<ChildProcess>,
): ClaudeCodeQueryOptions {
  const resolvedTools = resolveClaudeAllowedTools(
    effectiveAccessLevel,
    mcpServer !== undefined,
    options.allowedTools,
  )
  const permissionMode = resolveClaudePermissionMode(effectiveAccessLevel)
  const shouldWrapWindowsCmdShim =
    process.platform === 'win32' && isWindowsCmdShim(options.binaryPath)
  const queryOptions: ClaudeCodeQueryOptions = {
    abortController: options.abortController,
    cwd,
    model: options.model,
    maxTurns: resolveClaudeMaxTurns(effectiveAccessLevel, options.maxTurns),
    pathToClaudeCodeExecutable: options.binaryPath,
    settingSources: [],
    includePartialMessages: true,
    // Force the normal logged-in Claude Code path instead of inheriting
    // shell-level Anthropic/API routing env that can silently burn API credits.
    env: createClaudeCodeSubscriptionEnv(process.env),
  }
  applyClaudePermissionOptions(queryOptions, permissionMode)
  applyClaudeContextWindowOption(queryOptions, options.contextWindow)
  applyClaudeToolOptions(queryOptions, resolvedTools)
  const disallowedTools = resolveClaudeDisallowedTools(
    effectiveAccessLevel,
    mcpServer !== undefined,
  )
  if (disallowedTools !== undefined) {
    queryOptions.disallowedTools = disallowedTools
  }
  queryOptions.spawnClaudeCodeProcess = createClaudeCodeSpawner(shouldWrapWindowsCmdShim, children)
  if (mcpServer !== undefined) {
    queryOptions.mcpServers = { [HOST_MCP_SERVER_NAME]: mcpServer }
    queryOptions.tools = []
    queryOptions.skills = []
  }
  const systemPrompt = [
    options.systemPrompt,
    mcpServer === undefined ? undefined : buildClaudeRunbookOnlyScope(options.hostToolContext),
  ].filter((prompt): prompt is string => prompt !== undefined && prompt.trim().length > 0).join('\n\n')
  if (systemPrompt.length > 0) {
    queryOptions.systemPrompt = systemPrompt
  }

  return queryOptions
}

function applyClaudeContextWindowOption(
  queryOptions: ClaudeCodeQueryOptions,
  contextWindow: string | undefined,
): void {
  if (contextWindow?.trim().toLowerCase() !== '1m') {
    return
  }

  queryOptions.betas = [
    ...new Set([...(queryOptions.betas ?? []), CLAUDE_ONE_M_CONTEXT_BETA]),
  ]
}

function applyClaudePermissionOptions(
  queryOptions: ClaudeCodeQueryOptions,
  permissionMode: ClaudeCodeQueryOptions['permissionMode'],
): void {
  if (permissionMode !== undefined) {
    queryOptions.permissionMode = permissionMode
  }
  if (permissionMode === 'bypassPermissions') {
    queryOptions.allowDangerouslySkipPermissions = true
  }
}

function applyClaudeToolOptions(
  queryOptions: ClaudeCodeQueryOptions,
  resolvedTools: string[] | undefined,
): void {
  if (resolvedTools !== undefined) {
    queryOptions.allowedTools = resolvedTools
  }
  if (Array.isArray(resolvedTools) && resolvedTools.length === 0) {
    queryOptions.tools = []
  }
}


async function runClaudeCodeSession(
  session: AsyncIterable<unknown>,
  options: ClaudeCodeExecutionOptions,
  state: ClaudeCodeSessionState,
  effectiveAccessLevel: ClaudeCodeAccessLevel,
  onResult: () => void,
): Promise<void> {
  for await (const message of session) {
    if (options.abortController.signal.aborted) break

    handleClaudeSessionMessage(
      message,
      state,
      effectiveAccessLevel,
      options.debug,
      options.onDelta,
    )
    if (typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'result') {
      onResult()
    }
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}

function restoreLastAssistantTokenUsage(state: ClaudeCodeSessionState): void {
  if (state.lastAssistantTokenUsage?.contextTokens === undefined) {
    return
  }

  state.tokenUsage = {
    ...state.tokenUsage,
    ...state.lastAssistantTokenUsage,
  }
}

function applyContextUsage(
  state: ClaudeCodeSessionState,
  contextUsage: { totalTokens: number; maxTokens: number },
): void {
  if (contextUsage.totalTokens <= 0 && contextUsage.maxTokens <= 0) {
    return
  }

  const lastIterationTokenUsage = state.lastAssistantTokenUsage ?? state.tokenUsage
  state.tokenUsage = {
    inputTokens: lastIterationTokenUsage?.inputTokens ?? 0,
    outputTokens: lastIterationTokenUsage?.outputTokens ?? 0,
    contextTokens:
      lastIterationTokenUsage?.contextTokens ?? contextUsage.totalTokens,
    contextLimit: contextUsage.maxTokens > 0 ? contextUsage.maxTokens : lastIterationTokenUsage?.contextLimit,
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
    const message = errorMessage(err)
    if (!message.includes('ProcessTransport is not ready for writing')) {
      log.warn('[claude-code-provider] Failed to fetch context usage:', err)
    }
  }
}

function closeClaudeSession(session: ClaudeSdkSession): void {
  try {
    session.close()
  } catch {
    // Already closed or process already exited.
  }
}

function handleClaudeExecutionError(
  error: unknown,
  options: ClaudeCodeExecutionOptions,
): void {
  if (options.abortController.signal.aborted) {
    options.onDelta?.({ type: 'status', status: 'cancelled' })
    return
  }

  const message = errorMessage(error)
  if (options.hostToolContext !== undefined && /permission|not allowed|denied/i.test(message)) {
    log.warn('[claude-code-provider] denied non-runbook tool attempt', {
      agentSessionId: options.hostToolContext.session.id,
      error: message,
    })
    options.onDelta?.({ type: 'status', status: 'failed' })
    throw new Error('This incident chat can only use BitSentry runbook tools. You cannot directly use shell, file, or web tools here, but you can propose operator-reviewed runbooks that contain those actions.')
  }

  log.error('[claude-code-provider] Stream error:', error)
  options.onDelta?.({ type: 'status', status: 'failed' })
  throw error
}

export async function executeClaudeCode(
  options: ClaudeCodeExecutionOptions,
): Promise<LocalAiExecutionResult> {
  const effectiveAccessLevel =
    options.accessLevel ?? DEFAULT_CLAUDE_CODE_ACCESS_LEVEL
  const query = await loadClaudeSdkQuery()
  const scratchDirectory = await createNeutralClaudeScratchDirectory()
  let mcpServer: Awaited<ReturnType<typeof createClaudeHostMcpServer>> | undefined
  if (options.hostToolContext !== undefined) {
    mcpServer = await createClaudeHostMcpServer(options.hostToolContext)
  }
  const children = new Set<ChildProcess>()
  const queryOptions = buildClaudeCodeQueryOptions(
    options,
    effectiveAccessLevel,
    scratchDirectory,
    mcpServer,
    children,
  )

  // Each turn runs a fresh Claude Code session. The agent-runtime tracks the
  // full conversation (including tool calls + their results) in session.messages,
  // and the adapter serializes that transcript into the prompt, so a fresh
  // session sees the same context a resumed one would, without the failure
  // modes of session-id staleness, error-subtype interpretation, or transcript
  // duplication on resume + replay.
  const state: ClaudeCodeSessionState = {
    output: '',
    streamedOutput: false,
    sessionId: undefined,
    resumeCursor: undefined,
    tokenUsage: undefined,
    lastAssistantTokenUsage: undefined,
  }

  options.onDelta?.({ type: 'status', status: 'started' })
  let session: ClaudeSdkSession | undefined
  const prompt = createClaudePromptStream(options.prompt)
  const endTurnInput = () => {
    prompt.close()
    options.onDelta?.({ type: 'steer_handle', steer: null })
  }

  try {
    session = query({
      prompt: prompt.messages,
      options: queryOptions,
    })
    options.onDelta?.({
      type: 'steer_handle',
      steer: (text) => {
        if (!prompt.steer(text)) {
          return Promise.reject(new Error('The Claude Code turn already ended.'))
        }
        return Promise.resolve()
      },
    })
    await runClaudeCodeSession(session, options, state, effectiveAccessLevel, endTurnInput)
    if (!options.abortController.signal.aborted) {
      await updateClaudeContextUsage(session, state)
    }
  } catch (err: unknown) {
    handleClaudeExecutionError(err, options)
  } finally {
    endTurnInput()
    if (session !== undefined) {
      closeClaudeSession(session)
    }
    await settleClaudeProcesses(children)
    await rm(scratchDirectory, { recursive: true, force: true })
  }

  return {
    output: state.output,
    sessionId: state.sessionId,
    resumeCursor: state.resumeCursor,
    tokenUsage: state.tokenUsage,
  }
}
