import { agentProvidersLogger as defaultLogger, type AgentProvidersLogger } from '../logger.js'
import {
  asFiniteNumber,
  asRecord,
  asString,
  getErrorMessage,
  type JsonInputValue,
  type JsonObject,
  type JsonValue,
  type McpServerConfig,
  type ProviderStreamDelta,
  type ProviderTokenUsage,
} from '../types.js'
import { AcpClient, type AcpClientOptions } from './client.js'
import {
  extractAcpModelIds,
  findAcpEffortConfigOption,
  findAcpModelConfigOption,
  formatAcpMcpServers,
  parseAcpConfigOptions,
  resolveAcpSelectValue,
} from './config.js'
import { ACP_ERROR_CODES, AcpRequestError, isAcpAuthRequiredError } from './errors.js'
import {
  AcpToolCallRegistry,
  acpSessionEventToStreamDeltas,
  normalizeAcpSessionUpdate,
} from './normalizer.js'
import { decideAcpPermission, type AcpPermissionPolicyOptions } from './policy.js'
import type {
  AcpAgentCapabilities,
  AcpAuthMethod,
  AcpClientCapabilities,
  AcpClientInfo,
  AcpConfigOption,
  AcpContentBlock,
  AcpInitializeResult,
  AcpNotificationMessage,
  AcpPromptResult,
  AcpPromptUsage,
  AcpServerRequestMessage,
  AcpSessionEvent,
  AcpSessionResult,
  AcpStopReason,
} from './types.js'

const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000
const DEFAULT_CANCEL_GRACE_MS = 5_000
const SUPPORTED_PROTOCOL_VERSION = 1

export interface AcpSessionRuntimeOptions {
  client: AcpClient | AcpClientOptions
  clientInfo: AcpClientInfo
  clientCapabilities?: AcpClientCapabilities
  protocolVersion?: number
  initializeTimeoutMs?: number
  cancelGraceMs?: number
  permissionPolicy?: AcpPermissionPolicyOptions
  authMethodId?: string
  allowAuthenticate?: boolean
  onSessionEvent?: (event: AcpSessionEvent) => void
  onStreamDelta?: (delta: ProviderStreamDelta) => void
  onPermissionDecision?: (info: {
    decision: 'allow' | 'reject'
    toolCallId?: string
    title?: string
    kind?: string
  }) => void
  logger?: AgentProvidersLogger
}

export interface AcpStartSessionOptions {
  cwd: string
  mcpServers?: readonly McpServerConfig[]
  sessionId?: string
  mode?: 'new' | 'resume'
}

export interface AcpPromptOptions {
  sessionId: string
  prompt: string | readonly AcpContentBlock[]
  signal?: AbortSignal
  /** Defaults to `null` (no timeout) so multi-minute turns are never killed prematurely. */
  timeoutMs?: number | null
}

function parseAuthMethods(raw: unknown): AcpAuthMethod[] {
  if (!Array.isArray(raw)) return []
  const methods: AcpAuthMethod[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    const id = asString(record?.id)
    if (id === undefined) continue
    const rawType = asString(record?.type)
    const type =
      rawType === 'agent' || rawType === 'env_var' || rawType === 'terminal' ? rawType : undefined
    methods.push({
      id,
      name: asString(record?.name),
      description: asString(record?.description),
      type,
    })
  }
  return methods
}

function parseAgentCapabilities(raw: unknown): AcpAgentCapabilities {
  const record = asRecord(raw)
  if (record === undefined) return {}
  const sessionCaps = asRecord(record.sessionCapabilities)
  return {
    mcpCapabilities: parseMcpCapabilities(record.mcpCapabilities),
    sessionCapabilities: sessionCaps === undefined ? undefined : { resume: Boolean(sessionCaps.resume) },
  }
}

function parseMcpCapabilities(raw: JsonValue | undefined): AcpAgentCapabilities['mcpCapabilities'] {
  const mcpCaps = asRecord(raw)
  if (mcpCaps === undefined) return undefined
  return {
    acp: mcpCaps.acp === true,
    http: mcpCaps.http === true,
    sse: mcpCaps.sse === true,
    stdio: mcpCaps.stdio !== false,
  }
}

function parseAgentInfo(raw: JsonObject | undefined): AcpInitializeResult['agentInfo'] {
  if (raw === undefined) return undefined
  return {
    name: asString(raw.name),
    title: asString(raw.title),
    version: asString(raw.version),
  }
}

function parsePromptUsage(raw: unknown): AcpPromptUsage | undefined {
  const record = asRecord(raw)
  if (record === undefined) return undefined
  const inputTokens = asFiniteNumber(record.inputTokens) ?? asFiniteNumber(record.input_tokens)
  const outputTokens = asFiniteNumber(record.outputTokens) ?? asFiniteNumber(record.output_tokens)
  const cachedInputTokens =
    asFiniteNumber(record.cachedReadTokens) ??
    asFiniteNumber(record.cachedInputTokens) ??
    asFiniteNumber(record.cached_read_tokens)
  const reasoningTokens =
    asFiniteNumber(record.thoughtTokens) ??
    asFiniteNumber(record.reasoningTokens) ??
    asFiniteNumber(record.thought_tokens)
  const totalTokens = asFiniteNumber(record.totalTokens) ?? asFiniteNumber(record.total_tokens)

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    cachedInputTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined
  }
  return { inputTokens, outputTokens, cachedInputTokens, reasoningTokens, totalTokens }
}

function toContentBlocks(prompt: string | readonly AcpContentBlock[]): readonly AcpContentBlock[] {
  if (typeof prompt === 'string') return [{ type: 'text', text: prompt }]
  return prompt
}

export function describeAcpFailureStopReason(stopReason: AcpStopReason, detail?: string): string | undefined {
  if (stopReason === 'end_turn' || stopReason === 'cancelled') return undefined
  const suffix = detail !== undefined && detail.length > 0 ? `: ${detail}` : ''
  switch (stopReason) {
    case 'refusal':
      return `ACP agent refused the request${suffix}`
    case 'max_tokens':
      return `ACP agent stopped after reaching its token limit${suffix}`
    case 'max_turn_requests':
      return `ACP agent stopped after reaching its maximum turn request limit${suffix}`
    case 'error':
      return `ACP agent reported an execution error${suffix}`
    default:
      return undefined
  }
}

/**
 * Reusable, Effect-free ACP session lifecycle runtime: memoized `initialize`,
 * optional `-32000` auth, `session/new` & `session/resume`, category-first
 * `setModel`/`setEffort`, normalized event streaming, v1 & v2 permission policy,
 * live usage tracking, and bounded cancellation.
 */
export class AcpSessionRuntime {
  readonly client: AcpClient
  readonly toolRegistry = new AcpToolCallRegistry()

  private configOptions: AcpConfigOption[] = []
  private initPromise: Promise<AcpInitializeResult> | null = null
  private initResult: AcpInitializeResult | null = null
  private authenticated = false
  private latestContextUsed: number | undefined
  private latestContextLimit: number | undefined
  private readonly log: AgentProvidersLogger
  private readonly cancelGraceMs: number
  private readonly notificationListener: (notification: AcpNotificationMessage) => void

  constructor(private readonly options: AcpSessionRuntimeOptions) {
    this.client = options.client instanceof AcpClient ? options.client : new AcpClient(options.client)
    this.log = options.logger ?? defaultLogger
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS

    this.notificationListener = (notification) => {
      this.handleNotification(notification)
    }
    this.client.on('notification', this.notificationListener)
    this.client.setServerRequestHandler((request) => this.handleServerRequest(request))
  }

  get initializeResult(): AcpInitializeResult | null {
    return this.initResult
  }

  private handleNotification(notification: AcpNotificationMessage): void {
    if (notification.method !== 'session/update') return
    this.toolRegistry.recordSessionUpdate(notification.params)
    const event = normalizeAcpSessionUpdate(notification.params)
    if (event === null) return

    if (event.type === 'config_options_updated') {
      this.configOptions = parseAcpConfigOptions(event.rawConfigOptions)
    } else if (event.type === 'usage_updated') {
      if (event.used !== undefined) this.latestContextUsed = event.used
      if (event.size !== undefined && event.size > 0) this.latestContextLimit = event.size
    }

    this.options.onSessionEvent?.(event)
    if (this.options.onStreamDelta !== undefined) {
      for (const delta of acpSessionEventToStreamDeltas(event, this.toolRegistry)) {
        this.options.onStreamDelta(delta)
      }
    }
  }

  private async handleServerRequest(request: AcpServerRequestMessage): Promise<JsonInputValue> {
    if (request.method === 'session/request_permission') {
      if (this.options.permissionPolicy === undefined) {
        return { outcome: { outcome: 'cancelled' } }
      }
      const decided = await decideAcpPermission(
        request.params,
        this.options.permissionPolicy,
        this.toolRegistry,
      )
      this.options.onPermissionDecision?.({
        decision: decided.decision,
        toolCallId: decided.request.toolCallId,
        title: decided.request.title,
        kind: decided.request.kind,
      })
      return decided.response
    }

    throw new AcpRequestError(
      request.method,
      ACP_ERROR_CODES.METHOD_NOT_FOUND,
      `Method not supported: ${request.method}`,
    )
  }

  async initialize(): Promise<AcpInitializeResult> {
    if (this.initPromise !== null) return this.initPromise
    this.initPromise = this.performInitialize().catch((error: unknown) => {
      this.initPromise = null
      throw error
    })
    return this.initPromise
  }

  private async performInitialize(): Promise<AcpInitializeResult> {
    await this.client.start()
    const rawResult = await this.client.sendRequest(
      'initialize',
      {
        protocolVersion: this.options.protocolVersion ?? SUPPORTED_PROTOCOL_VERSION,
        clientCapabilities: this.options.clientCapabilities ?? {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: this.options.clientInfo,
      },
      { timeoutMs: this.options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS },
    )

    const record = asRecord(rawResult) ?? {}
    const agentInfoRecord = asRecord(record.agentInfo) ?? asRecord(record.info)
    const parsed: AcpInitializeResult = {
      protocolVersion: asFiniteNumber(record.protocolVersion) ?? SUPPORTED_PROTOCOL_VERSION,
      agentInfo: parseAgentInfo(agentInfoRecord),
      agentCapabilities: parseAgentCapabilities(record.agentCapabilities ?? record.capabilities),
      authMethods: parseAuthMethods(record.authMethods),
      raw: record,
    }

    this.initResult = parsed
    return parsed
  }

  async authenticate(methodId?: string): Promise<void> {
    const init = await this.initialize()
    const chosenId = methodId ?? this.options.authMethodId ?? init.authMethods[0]?.id
    if (chosenId === undefined) return
    await this.client.sendRequest('authenticate', { methodId: chosenId })
    this.authenticated = true
  }

  private async runWithOptionalAuth<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      if (!this.authenticated && this.options.allowAuthenticate === true && isAcpAuthRequiredError(error)) {
        await this.authenticate()
        return operation()
      }
      throw error
    }
  }

  async openSession(sessionOptions: AcpStartSessionOptions): Promise<AcpSessionResult> {
    const init = await this.initialize()
    const mcpServers = formatAcpMcpServers(
      sessionOptions.mcpServers ?? [],
      init.agentCapabilities.mcpCapabilities,
    )

    const useResume =
      sessionOptions.mode === 'resume' &&
      sessionOptions.sessionId !== undefined &&
      Boolean(init.agentCapabilities.sessionCapabilities?.resume)
    const method = useResume ? 'session/resume' : 'session/new'
    const params = { cwd: sessionOptions.cwd, mcpServers, ...(useResume ? { sessionId: sessionOptions.sessionId } : {}) }

    const rawResult = await this.runWithOptionalAuth(() => this.client.sendRequest(method, params))
    const record = asRecord(rawResult) ?? {}
    const sessionId = asString(record.sessionId) ?? sessionOptions.sessionId
    if (sessionId === undefined) {
      throw new Error(`ACP ${method} returned no sessionId`)
    }

    const configOptions = parseAcpConfigOptions(record.configOptions)
    this.configOptions = configOptions
    return {
      sessionId,
      configOptions,
      modelIds: extractAcpModelIds(record),
      raw: record,
    }
  }

  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<boolean> {
    try {
      const response = await this.client.sendRequest('session/set_config_option', {
        sessionId,
        configId,
        value,
      })
      const record = asRecord(response)
      if (record?.configOptions !== undefined) {
        this.configOptions = parseAcpConfigOptions(record.configOptions)
      } else {
        this.configOptions = this.configOptions.map((opt) =>
          opt.id === configId ? { ...opt, currentValue: value } : opt,
        )
      }
      return true
    } catch (error) {
      this.log.warn(`[acp-runtime] set_config_option(${configId}) failed: ${getErrorMessage(error)}`)
      return false
    }
  }

  async setModel(sessionId: string, modelId: string): Promise<{ applied: boolean; warning?: string }> {
    const modelOption = findAcpModelConfigOption(this.configOptions)
    if (modelOption !== undefined) {
      const resolved = resolveAcpSelectValue(modelOption, modelId) ?? modelId
      if (await this.setConfigOption(sessionId, modelOption.id, resolved)) {
        return { applied: true }
      }
    }

    try {
      await this.client.sendRequest('session/set_model', { sessionId, modelId })
      return { applied: true }
    } catch (setModelError) {
      if (await this.setConfigOption(sessionId, 'model', modelId)) {
        return { applied: true }
      }
      const warning = `Unable to set ACP model to "${modelId}": ${getErrorMessage(setModelError)}`
      this.log.warn(`[acp-runtime] ${warning}`)
      return { applied: false, warning }
    }
  }

  async setEffort(sessionId: string, effort: string): Promise<{ applied: boolean; warning?: string }> {
    const effortOption = findAcpEffortConfigOption(this.configOptions, effort)
    if (effortOption === undefined) {
      return { applied: false }
    }
    const resolved = resolveAcpSelectValue(effortOption, effort)
    if (resolved === undefined) {
      const warning = `ACP agent does not offer effort value "${effort}" for config option "${effortOption.id}"`
      this.log.warn(`[acp-runtime] ${warning}`)
      return { applied: false, warning }
    }
    const applied = await this.setConfigOption(sessionId, effortOption.id, resolved)
    if (applied) return { applied: true }
    return { applied: false, warning: `Failed to set ACP effort "${resolved}"` }
  }

  async prompt(promptOptions: AcpPromptOptions): Promise<AcpPromptResult> {
    const blocks = toContentBlocks(promptOptions.prompt)

    let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      this.client.cancelSession(promptOptions.sessionId)
      if (this.cancelGraceMs > 0) {
        cancelGraceTimer = setTimeout(() => {
          void this.client.kill()
        }, this.cancelGraceMs)
        cancelGraceTimer.unref()
      }
    }

    if (promptOptions.signal?.aborted === true) {
      onAbort()
    } else {
      promptOptions.signal?.addEventListener('abort', onAbort, { once: true })
    }

    try {
      const rawResult = await this.client.sendRequest(
        'session/prompt',
        { sessionId: promptOptions.sessionId, prompt: blocks },
        { timeoutMs: promptOptions.timeoutMs ?? null },
      )
      const record = asRecord(rawResult) ?? {}
      const stopReason = asString(record.stopReason) ?? 'end_turn'
      const usage = parsePromptUsage(record.usage)
      const errorDetail = asString(record.error) ?? asString(asRecord(record.error)?.message)
      const error = describeAcpFailureStopReason(stopReason, errorDetail)

      if (usage !== undefined && this.options.onStreamDelta !== undefined) {
        this.options.onStreamDelta({
          type: 'token_usage',
          tokenUsage: this.mergeUsageWithContext(usage),
        })
      }

      return { stopReason, usage, error, raw: record }
    } finally {
      if (cancelGraceTimer !== undefined) clearTimeout(cancelGraceTimer)
      promptOptions.signal?.removeEventListener('abort', onAbort)
    }
  }

  mergeUsageWithContext(usage: AcpPromptUsage): ProviderTokenUsage {
    return {
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cachedInputTokens: usage.cachedInputTokens,
      reasoningTokens: usage.reasoningTokens,
      contextTokens: this.latestContextUsed,
      contextLimit: this.latestContextLimit,
    }
  }

  async dispose(): Promise<void> {
    this.client.off('notification', this.notificationListener)
    this.client.setServerRequestHandler(undefined)
    await this.client.kill()
  }
}
