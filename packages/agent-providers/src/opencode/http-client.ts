import { createAssistantTextJoiner, type AssistantTextJoiner } from '../create-assistant-text-joiner.js'
import { agentProvidersLogger as log } from '../logger.js'
import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  asString,
  getErrorMessage,
  type AccessLevel,
  type JsonObject,
  type ProviderStreamDelta,
  type ProviderTokenUsage,
} from '../types.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_INFO_PROBE_TIMEOUT_MS = 1_500
const DEFAULT_SSE_IDLE_TIMEOUT_MS = 300_000

export interface OpenCode2ClientOptions {
  baseUrl: string
  password?: string
  username?: string
  /** Working directory for new sessions, sent as the session `location`. */
  directory?: string
  requestTimeoutMs?: number
}

export interface OpenCode2ServerInfo {
  version?: string
  directory?: string
  raw: JsonObject
}

export interface OpenCode2PromptRequest {
  sessionId: string
  text: string
  delivery?: 'steer' | 'queue'
}

export interface OpenCode2SessionRequest {
  title?: string
  /** `provider/model`, e.g. `opencode-go/deepseek-v4.1-flash`. */
  model?: string
  variant?: string
}

export interface OpenCode2SseEvent {
  type: string
  sessionId?: string
  properties: JsonObject
  raw: JsonObject
}

export interface OpenCode2RunTurnOptions {
  prompt: string
  model?: string
  variant?: string
  sessionId?: string
  accessLevel: AccessLevel
  /** Allowed tool prefixes (e.g. `bitsentry_`) automatically approved on `permission.asked`. */
  allowedToolNames?: ReadonlySet<string>
  abortSignal?: AbortSignal
  sseIdleTimeoutMs?: number | null
  onDelta?: (delta: ProviderStreamDelta) => void
}

export interface OpenCode2RunTurnResult {
  output: string
  sessionId: string
  tokenUsage?: ProviderTokenUsage
  variantUnavailable?: boolean
}

function normalizeBaseUrl(url: string): string {
  let result = url
  while (result.endsWith('/')) {
    result = result.slice(0, -1)
  }
  return result
}

interface OpenCodeModelRef {
  providerID: string
  id: string
  variant?: string
}

function toOpenCodeModelRef(
  model: string | undefined,
  variant: string | undefined,
): OpenCodeModelRef | undefined {
  if (model === undefined || model.length === 0) return undefined
  const separator = model.indexOf('/')
  if (separator <= 0 || separator === model.length - 1) {
    throw new Error(`OpenCode model "${model}" must look like provider/model`)
  }
  return {
    providerID: model.slice(0, separator),
    id: model.slice(separator + 1),
    ...(variant === undefined || variant.length === 0 ? {} : { variant }),
  }
}

function readResponseData(raw: JsonObject): JsonObject {
  return asRecord(raw.data) ?? raw
}

interface OpenCodeRequestHeaders {
  [header: string]: string
}

function buildAuthHeaders(username: string, password: string | undefined): OpenCodeRequestHeaders {
  const headers: OpenCodeRequestHeaders = {}
  if (password !== undefined && password.length > 0) {
    // OpenCode 2 uses UTF-8 HTTP Basic auth (`opencode:<password>`).
    const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
    headers.authorization = `Basic ${encoded}`
  }
  return headers
}

function formatIdleDuration(timeoutMs: number): string {
  if (timeoutMs < 1_000) return `${String(timeoutMs)}ms`
  return `${String(Math.round(timeoutMs / 1_000))}s`
}

function isPermissionAllowed(
  permissionName: string | undefined,
  accessLevel: AccessLevel,
  allowedToolNames?: ReadonlySet<string>,
): boolean {
  if (accessLevel === 'full-access') return true
  if (permissionName === undefined) return false
  if (allowedToolNames?.has(permissionName) === true) return true
  if (accessLevel === 'runbook-only') return permissionName === 'question'
  return (
    permissionName === 'read' ||
    permissionName === 'glob' ||
    permissionName === 'grep' ||
    permissionName === 'edit' ||
    permissionName === 'question'
  )
}

function extractSseEvent(raw: unknown): OpenCode2SseEvent | null {
  const event = asRecord(raw)
  if (event === undefined) return null
  const type = asString(event.type)
  if (type === undefined) return null
  const properties = asRecord(event.data) ?? {}
  return { type, sessionId: asString(properties.sessionID), properties, raw: event }
}

function extractStepEndedTokenUsage(properties: JsonObject): ProviderTokenUsage | undefined {
  const tokens = asRecord(properties.tokens) ?? asRecord(properties.usage)
  if (tokens === undefined) return undefined
  const input = asFiniteNumber(tokens.input) ?? asFiniteNumber(tokens.inputTokens)
  const output = asFiniteNumber(tokens.output) ?? asFiniteNumber(tokens.outputTokens)
  const reasoning = asFiniteNumber(tokens.reasoning) ?? asFiniteNumber(tokens.reasoningTokens)
  const cache = asRecord(tokens.cache)
  const cachedInput = asFiniteNumber(cache?.read) ?? asFiniteNumber(tokens.cachedInputTokens)
  const cacheCreation = asFiniteNumber(cache?.write) ?? asFiniteNumber(tokens.cacheCreationTokens)
  let summedTotal: number | undefined
  if (input !== undefined || output !== undefined) {
    summedTotal = (input ?? 0) + (output ?? 0) + (cachedInput ?? 0) + (cacheCreation ?? 0)
  }
  const total = asFiniteNumber(tokens.total) ?? summedTotal

  if (input === undefined && output === undefined && total === undefined) return undefined
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    ...(cachedInput === undefined ? {} : { cachedInputTokens: cachedInput }),
    ...(cacheCreation === undefined ? {} : { cacheCreationTokens: cacheCreation }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
    ...(total === undefined ? {} : { contextTokens: total }),
  }
}

function openCodeTextBlockKey(properties: JsonObject): string | undefined {
  const messageId = asString(properties.assistantMessageID)
  if (messageId === undefined) return undefined
  const ordinal = properties.ordinal
  return `${messageId}:${typeof ordinal === 'number' ? String(ordinal) : ''}`
}

function extractErrorDetailFromProperties(properties: JsonObject): string {
  const errorRecord = asRecord(properties.error)
  return (
    asNonEmptyString(errorRecord?.message) ??
    asNonEmptyString(errorRecord?.type) ??
    'OpenCode execution failed'
  )
}

function parseSseDataBlocks(
  buffer: string,
  onEventData: (data: string) => void,
): string {
  const blocks = buffer.split(/\r?\n\r?\n/)
  const remainder = blocks.pop() ?? ''
  for (const block of blocks) {
    const dataLines: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        // Per WHATWG SSE spec, strip at most a single leading U+0020 space after `data:`.
        dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5))
      }
    }
    if (dataLines.length > 0) {
      onEventData(dataLines.join('\n'))
    }
  }
  return remainder
}

/**
 * Zero-dependency, Effect-free HTTP + SSE client for OpenCode 2.x servers
 * (`opencode serve`), aligned with `@opencode/protocol` routes & event schemas
 * used by T3 Code `provider-opencode`.
 */
export class OpenCode2HttpClient {
  private readonly baseUrl: string
  private readonly username: string
  private readonly password: string | undefined
  private readonly directory: string | undefined
  private readonly requestTimeoutMs: number

  constructor(options: OpenCode2ClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl)
    this.username = options.username ?? 'opencode'
    this.password = options.password
    this.directory = options.directory
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  private headers(extra?: OpenCodeRequestHeaders): OpenCodeRequestHeaders {
    return {
      ...buildAuthHeaders(this.username, this.password),
      ...extra,
    }
  }

  private async requestJson(
    method: 'GET' | 'POST',
    routePath: string,
    options: { body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<JsonObject> {
    const controller = new AbortController()
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs
    const timer = setTimeout(() => {
      controller.abort()
    }, timeoutMs)

    const onExternalAbort = (): void => {
      controller.abort()
    }
    if (options.signal?.aborted === true) {
      controller.abort()
    } else {
      options.signal?.addEventListener('abort', onExternalAbort, { once: true })
    }

    const requestHeaders: OpenCodeRequestHeaders = { accept: 'application/json' }
    if (options.body !== undefined) requestHeaders['content-type'] = 'application/json'

    try {
      const response = await fetch(`${this.baseUrl}${routePath}`, {
        method,
        headers: this.headers(requestHeaders),
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      })

      const text = await response.text()
      if (!response.ok) {
        let message = text.trim()
        try {
          const parsed = asRecord(JSON.parse(text) as unknown)
          message =
            asNonEmptyString(parsed?.message) ??
            asNonEmptyString(asRecord(parsed?.data)?.message) ??
            asNonEmptyString(asRecord(parsed?.error)?.message) ??
            message
        } catch {
          // Keep plain response body.
        }
        throw new Error(
          `OpenCode HTTP ${String(response.status)} ${method} ${routePath}: ${message || response.statusText}`,
        )
      }

      if (text.trim().length === 0) return {}
      try {
        return asRecord(JSON.parse(text) as unknown) ?? {}
      } catch {
        return { text }
      }
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  /** Fast health & version check via `GET /api/info` (returns null if unreachable). */
  async probeInfo(
    timeoutMs = DEFAULT_INFO_PROBE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<OpenCode2ServerInfo | null> {
    if (signal?.aborted === true) return null
    try {
      const raw = await this.requestJson('GET', '/api/info', { timeoutMs, signal })
      return {
        version: asString(raw.version),
        directory: asString(raw.directory),
        raw,
      }
    } catch {
      return null
    }
  }

  /** Creates a session (`POST /api/session`) with its model and location, and returns its id. */
  async createSession(request: OpenCode2SessionRequest = {}, signal?: AbortSignal): Promise<string> {
    const model = toOpenCodeModelRef(request.model, request.variant)
    const hasDirectory = this.directory !== undefined && this.directory.length > 0
    const body = {
      ...(request.title === undefined ? {} : { title: request.title }),
      ...(model === undefined ? {} : { model }),
      ...(hasDirectory ? { location: { directory: this.directory } } : {}),
    }
    const raw = await this.requestJson('POST', '/api/session', { body, signal })
    const id = asString(readResponseData(raw).id)
    if (id === undefined) {
      throw new Error('OpenCode /api/session returned no session id')
    }
    return id
  }

  /** Switches the model of an existing session (`POST /api/session/:id/model`). */
  async selectModel(
    sessionId: string,
    model: string,
    variant: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const ref = toOpenCodeModelRef(model, variant)
    if (ref === undefined) return
    await this.requestJson('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, {
      body: { model: ref },
      signal,
    })
  }

  async sendPrompt(request: OpenCode2PromptRequest, signal?: AbortSignal): Promise<void> {
    const body = {
      text: request.text,
      ...(request.delivery === undefined ? {} : { delivery: request.delivery }),
    }
    await this.requestJson('POST', `/api/session/${encodeURIComponent(request.sessionId)}/prompt`, {
      body,
      signal,
    })
  }

  private async prepareSession(options: OpenCode2RunTurnOptions): Promise<string> {
    if (options.sessionId === undefined) {
      return this.createSession({ model: options.model, variant: options.variant }, options.abortSignal)
    }
    if (options.model !== undefined && options.model.length > 0) {
      await this.selectModel(options.sessionId, options.model, options.variant, options.abortSignal)
    }
    return options.sessionId
  }

  async interruptSession(sessionId: string): Promise<void> {
    try {
      await this.requestJson('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
        timeoutMs: 5_000,
      })
    } catch (error) {
      log.warn(`[opencode-http] Failed to interrupt session ${sessionId}: ${getErrorMessage(error)}`)
    }
  }

  async replyPermission(
    sessionId: string,
    requestId: string,
    decision: 'once' | 'always' | 'reject',
  ): Promise<void> {
    await this.requestJson(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      { body: { decision } },
    )
  }

  /**
   * Executes one full turn against an OpenCode 2.x server over HTTP + SSE:
   * subscribes to `GET /api/event` first so no early events are dropped, posts
   * `POST /api/session/:id/prompt`, exposes a live `steer_handle` using
   * `delivery: 'steer'`, auto-handles `permission.asked`, tracks `session.step.ended`
   * token usage, and sends `POST /api/session/:id/interrupt` on abort.
   */
  async runTurn(options: OpenCode2RunTurnOptions): Promise<OpenCode2RunTurnResult> {
    const isAborted = (): boolean => options.abortSignal?.aborted === true
    if (isAborted()) {
      options.onDelta?.({ type: 'status', status: 'cancelled' })
      return { output: '', sessionId: options.sessionId ?? '' }
    }

    let sessionId: string
    try {
      sessionId = await this.prepareSession(options)
    } catch (err) {
      if (isAborted()) {
        options.onDelta?.({ type: 'status', status: 'cancelled' })
        return { output: '', sessionId: options.sessionId ?? '' }
      }
      throw err
    }

    if (isAborted()) {
      options.onDelta?.({ type: 'status', status: 'cancelled' })
      return { output: '', sessionId }
    }

    const sseController = new AbortController()
    const idleTimeoutMs =
      options.sseIdleTimeoutMs === undefined ? DEFAULT_SSE_IDLE_TIMEOUT_MS : options.sseIdleTimeoutMs
    const turnState = {
      output: '',
      tokenUsage: undefined as ProviderTokenUsage | undefined,
      finished: false,
      turnError: undefined as Error | undefined,
      variantUnavailable: false,
      toolNames: new Map<string, string>(),
      textJoiner: createAssistantTextJoiner(),
    }

    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const resetIdleTimer = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      if (idleTimeoutMs === null) return
      idleTimer = setTimeout(() => {
        if (!turnState.finished) {
          const durationLabel = formatIdleDuration(idleTimeoutMs)
          turnState.turnError = new Error(
            `OpenCode SSE event stream timed out after ${durationLabel} of silence`,
          )
          sseController.abort()
        }
      }, idleTimeoutMs)
    }

    let promptDispatched = false
    const onExternalAbort = (): void => {
      if (promptDispatched) {
        void this.interruptSession(sessionId)
      }
      sseController.abort()
    }
    options.abortSignal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      const response = await fetch(`${this.baseUrl}/api/event`, {
        method: 'GET',
        headers: this.headers({ accept: 'text/event-stream' }),
        signal: sseController.signal,
      })
      if (!response.ok || response.body === null) {
        throw new Error(`OpenCode SSE /api/event failed with HTTP ${String(response.status)}`)
      }

      if (isAborted()) {
        sseController.abort()
        options.onDelta?.({ type: 'status', status: 'cancelled' })
        return { output: turnState.output, sessionId, tokenUsage: turnState.tokenUsage }
      }

      options.onDelta?.({ type: 'status', status: 'started' })

      promptDispatched = true
      await this.sendPrompt({ sessionId, text: options.prompt }, sseController.signal)

      // Expose steer only after the initial prompt has been accepted so a steer
      // callback can never race ahead of the turn's opening prompt.
      options.onDelta?.({
        type: 'steer_handle',
        steer: async (text: string) => {
          if (turnState.finished) {
            throw new Error('The OpenCode turn already ended.')
          }
          await this.sendPrompt({ sessionId, text, delivery: 'steer' })
        },
      })

      resetIdleTimer()
      await this.consumeSseResponse(
        response.body,
        sessionId,
        options,
        turnState,
        sseController,
        resetIdleTimer,
      )
    } catch (err) {
      if (!isAborted()) {
        throw err
      }
    } finally {
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      options.abortSignal?.removeEventListener('abort', onExternalAbort)
      options.onDelta?.({ type: 'steer_handle', steer: null })
    }

    if (isAborted()) {
      options.onDelta?.({ type: 'status', status: 'cancelled' })
      return { output: turnState.output, sessionId, tokenUsage: turnState.tokenUsage }
    }

    if (turnState.variantUnavailable) {
      return {
        output: turnState.output,
        sessionId,
        tokenUsage: turnState.tokenUsage,
        variantUnavailable: true,
      }
    }

    if (turnState.turnError !== undefined) {
      options.onDelta?.({ type: 'status', status: 'failed' })
      throw turnState.turnError
    }

    options.onDelta?.({ type: 'status', status: 'completed' })
    return { output: turnState.output, sessionId, tokenUsage: turnState.tokenUsage }
  }

  private async consumeSseResponse(
    body: ReadableStream<Uint8Array>,
    sessionId: string,
    options: OpenCode2RunTurnOptions,
    turnState: {
      output: string
      tokenUsage: ProviderTokenUsage | undefined
      finished: boolean
      turnError: Error | undefined
      variantUnavailable: boolean
      toolNames: Map<string, string>
      textJoiner: AssistantTextJoiner
    },
    sseController: AbortController,
    resetIdleTimer: () => void,
  ): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      for (;;) {
        if (turnState.finished) break
        const { value, done } = await reader.read()
        if (done) {
          buffer += decoder.decode()
          if (buffer.trim().length > 0) {
            parseSseDataBlocks(`${buffer}\n\n`, (data) => {
              try {
                const event = extractSseEvent(JSON.parse(data) as unknown)
                if (event !== null) {
                  this.handleTurnSseEvent(
                    event,
                    sessionId,
                    options,
                    turnState,
                    sseController,
                    resetIdleTimer,
                  )
                }
              } catch {
                // Ignore trailing heartbeat/comment frames.
              }
            })
          }
          break
        }
        buffer += decoder.decode(value, { stream: true })
        buffer = parseSseDataBlocks(buffer, (data) => {
          try {
            const event = extractSseEvent(JSON.parse(data) as unknown)
            if (event !== null) {
              this.handleTurnSseEvent(
                event,
                sessionId,
                options,
                turnState,
                sseController,
                resetIdleTimer,
              )
            }
          } catch {
            // Ignore heartbeat/comment or malformed SSE frames.
          }
        })
      }
    } catch (readError) {
      if (!turnState.finished && options.abortSignal?.aborted !== true) {
        turnState.turnError =
          turnState.turnError ??
          (readError instanceof Error ? readError : new Error(String(readError)))
      }
    } finally {
      reader.releaseLock()
    }
  }

  private handleTurnSseEvent(
    event: OpenCode2SseEvent,
    sessionId: string,
    options: OpenCode2RunTurnOptions,
    turnState: {
      output: string
      tokenUsage: ProviderTokenUsage | undefined
      finished: boolean
      turnError: Error | undefined
      variantUnavailable: boolean
      toolNames: Map<string, string>
      textJoiner: AssistantTextJoiner
    },
    sseController: AbortController,
    resetIdleTimer: () => void,
  ): void {
    if (event.sessionId !== undefined && event.sessionId !== sessionId) return
    resetIdleTimer()

    if (this.handleStreamContentEvent(event, options, turnState)) return

    if (event.type === 'permission.asked') {
      this.handlePermissionAskedEvent(event.properties, sessionId, options)
      return
    }

    if (this.applyTerminalEvent(event, options, turnState)) {
      turnState.finished = true
      sseController.abort()
    }
  }

  private applyTerminalEvent(
    event: OpenCode2SseEvent,
    options: OpenCode2RunTurnOptions,
    turnState: { output: string; turnError: Error | undefined; variantUnavailable: boolean },
  ): boolean {
    switch (event.type) {
      case 'session.execution.succeeded':
      case 'session.idle':
        return true
      case 'session.execution.failed': {
        const detail = extractErrorDetailFromProperties(event.properties)
        if (/variant unavailable/i.test(detail) && turnState.output.trim().length === 0) {
          turnState.variantUnavailable = true
        }
        turnState.turnError = new Error(detail)
        return true
      }
      case 'session.execution.interrupted': {
        if (options.abortSignal?.aborted !== true) {
          const reason = asNonEmptyString(event.properties.reason) ?? 'unknown reason'
          turnState.turnError = new Error(`OpenCode stopped the turn (${reason})`)
        }
        return true
      }
      default:
        return false
    }
  }

  private handleStreamContentEvent(
    event: OpenCode2SseEvent,
    options: OpenCode2RunTurnOptions,
    turnState: {
      output: string
      tokenUsage: ProviderTokenUsage | undefined
      toolNames: Map<string, string>
      textJoiner: AssistantTextJoiner
    },
  ): boolean {
    switch (event.type) {
      case 'session.text.delta': {
        const delta = asString(event.properties.delta) ?? asString(event.properties.text)
        if (delta !== undefined && delta.length > 0) {
          const text = turnState.textJoiner.join(delta, openCodeTextBlockKey(event.properties))
          turnState.output += text
          options.onDelta?.({ type: 'text', text })
        }
        return true
      }
      case 'session.reasoning.delta': {
        const delta = asString(event.properties.delta) ?? asString(event.properties.text)
        if (delta !== undefined && delta.length > 0) {
          options.onDelta?.({ type: 'reasoning', text: delta })
        }
        return true
      }
      case 'session.tool.input.started': {
        turnState.textJoiner.startBlock()
        const toolName = asString(event.properties.name) ?? 'tool'
        const callId = asString(event.properties.id)
        if (callId !== undefined) turnState.toolNames.set(callId, toolName)
        options.onDelta?.({ type: 'tool_start', toolName, status: 'started' })
        return true
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const callId = asString(event.properties.id)
        const toolName = callId === undefined ? undefined : turnState.toolNames.get(callId)
        const status = event.type === 'session.tool.failed' ? 'failed' : 'completed'
        options.onDelta?.({ type: 'tool_end', toolName, status })
        return true
      }
      case 'session.step.ended': {
        const usage = extractStepEndedTokenUsage(event.properties)
        if (usage !== undefined) {
          turnState.tokenUsage = usage
          options.onDelta?.({ type: 'token_usage', tokenUsage: usage })
        }
        return true
      }
      default:
        return false
    }
  }

  private handlePermissionAskedEvent(
    properties: JsonObject,
    sessionId: string,
    options: OpenCode2RunTurnOptions,
  ): void {
    const reqId = asString(properties.id)
    if (reqId === undefined) return
    const permission = asString(properties.action)
    const allowed = isPermissionAllowed(permission, options.accessLevel, options.allowedToolNames)
    void this.replyPermission(sessionId, reqId, allowed ? 'once' : 'reject').catch(
      (err: unknown) => {
        log.warn(`[opencode-http] permission reply failed: ${getErrorMessage(err)}`)
      },
    )
  }
}
