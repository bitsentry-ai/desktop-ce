import { getAgentProcessRuntime } from '../process/process-runtime.js'
import type { ChildProcessWithoutNullStreams } from 'child_process'
import { EventEmitter } from 'events'
import { agentProvidersLogger as defaultLogger, type AgentProvidersLogger } from '../logger.js'
import { createCodingAgentsProcessEnv } from '../process/process-env.js'
import {
  DEFAULT_RPC_MAX_LINE_BYTES,
  DEFAULT_RPC_REQUEST_TIMEOUT_MS,
  DEFAULT_RPC_STDERR_BUFFER,
  NdjsonLineBuffer,
  terminateRpcChild,
  writeNdjsonLine,
} from '../process/ndjson-stdio.js'
import { redactStderrSecrets, sanitizeStderrTail } from '../process/stderr.js'
import { asRecord, asString, getErrorMessage, type JsonInputValue, type JsonObject, type JsonValue } from '../types.js'
import {
  ACP_ERROR_CODES,
  AcpProcessExitedError,
  AcpRequestError,
  AcpTimeoutError,
  AcpTransportError,
} from './errors.js'
import type {
  AcpJsonRpcId,
  AcpNotificationMessage,
  AcpServerRequestMessage,
} from './types.js'

const EXIT_STATUS_SETTLE_MS = 250

export interface AcpClientOptions {
  command: string
  args?: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  /** Default per-request RPC timeout in ms. Pass `null` to disable by default. */
  requestTimeoutMs?: number | null
  maxLineBytes?: number
  logger?: AgentProvidersLogger
  /** Override stderr error label prefix (default: 'ACP'). */
  stderrLabel?: string
}

export interface AcpSendRequestOptions {
  /** Override timeout for this request in ms; pass `null` to wait without an RPC timeout (e.g. `session/prompt`). */
  timeoutMs?: number | null
}

export type AcpServerRequestHandler = (
  request: AcpServerRequestMessage,
) => Promise<JsonInputValue> | JsonInputValue

interface PendingRequest {
  method: string
  timeout: ReturnType<typeof setTimeout> | undefined
  resolve: (value: JsonValue) => void
  reject: (error: Error) => void
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: number
  method: string
  params?: unknown
}

interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: AcpJsonRpcId
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

interface MessageMetadata {
  hasId: boolean
  id: AcpJsonRpcId | undefined
  hasResult: boolean
  hasError: boolean
  method: string | undefined
}

function correlationKey(id: AcpJsonRpcId): string {
  if (typeof id === 'number') return `number:${String(id)}`
  if (typeof id === 'string') return `string:${id}`
  return 'null'
}

function getJsonRpcId(rawId: unknown): AcpJsonRpcId | undefined {
  if (rawId === null || typeof rawId === 'number' || typeof rawId === 'string') {
    return rawId
  }
  return undefined
}

function getMessageMetadata(parsed: JsonObject): MessageMetadata {
  return {
    hasId: Object.prototype.hasOwnProperty.call(parsed, 'id'),
    id: getJsonRpcId(parsed.id),
    hasResult: Object.prototype.hasOwnProperty.call(parsed, 'result'),
    hasError: Object.prototype.hasOwnProperty.call(parsed, 'error'),
    method: asString(parsed.method),
  }
}

function parseRpcError(
  method: string,
  rawError: unknown,
  label: string,
): AcpRequestError {
  const record = asRecord(rawError)
  const rawCode = record?.code
  let code: number = ACP_ERROR_CODES.INTERNAL_ERROR
  if (typeof rawCode === 'number' && Number.isInteger(rawCode)) code = rawCode
  const message = asString(record?.message) ?? `${label} RPC error for ${method}`
  return new AcpRequestError(method, code, message, record?.data)
}

function resolveTimeoutMs(value: number | null | undefined, fallback: number | null): number | null {
  if (value === null) return null
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  return fallback
}

/**
 * Generic, Effect-free NDJSON JSON-RPC 2.0 client for Agent Client Protocol (ACP)
 * agents over stdio.
 */
export class AcpClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null
  private newestChild: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<string, PendingRequest>()
  private nextId = 1
  private readonly lineBuffer: NdjsonLineBuffer
  private stderrBuffer = ''
  private closed = false
  private exitCode: number | null = null
  private exitSignal: NodeJS.Signals | null = null
  private termination: Promise<void> | null = null
  private serverRequestHandler: AcpServerRequestHandler | undefined
  private readonly defaultRequestTimeoutMs: number | null
  private readonly maxLineBytes: number
  private readonly log: AgentProvidersLogger
  private readonly stderrLabel: string

  constructor(private readonly options: AcpClientOptions) {
    super()
    this.defaultRequestTimeoutMs = resolveTimeoutMs(
      options.requestTimeoutMs,
      DEFAULT_RPC_REQUEST_TIMEOUT_MS,
    )
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_RPC_MAX_LINE_BYTES
    this.lineBuffer = new NdjsonLineBuffer(this.maxLineBytes)
    this.log = options.logger ?? defaultLogger
    this.stderrLabel = options.stderrLabel ?? 'ACP'
  }

  start(): Promise<void> {
    if (this.child !== null && !this.closed) {
      return Promise.resolve()
    }

    this.closed = false
    this.lineBuffer.reset()
    this.exitCode = null
    this.exitSignal = null

    const child = getAgentProcessRuntime().spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      // POSIX process group so termination reaches the agent's own children.
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32',
      env: this.options.env ?? createCodingAgentsProcessEnv(process.env),
    })
    this.child = child
    this.newestChild = child
    // A replaced process can still report its end. That must not touch the session that took its place.
    const isReplaced = () => this.newestChild !== child

    child.stdin.on('error', (err) => {
      if (!this.closed && !isReplaced()) {
        this.log.warn(`[acp-client] Stdin error (${this.options.command}): ${err.message}`)
        void this.cleanup(`stdin error: ${err.message}`)
      }
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (isReplaced()) return
      this.lineBuffer.push(chunk, {
        onLine: (line) => { this.handleOutputLine(line) },
        onLineTooLong: (line) => {
          this.emit('parseError', {
            error: `ACP stdout line exceeded ${String(this.maxLineBytes)} bytes`,
            raw: line.slice(0, 500),
          })
        },
        onRemainderOverflow: (limitMb) => {
          this.log.error(`[acp-client] Stdout line exceeded ${String(limitMb)} MiB safety cap`)
          void this.cleanup(`stdout line exceeded ${String(limitMb)} MiB limit`)
        },
      })
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text: string) => {
      if (isReplaced()) return
      // Kept as it arrives, because a secret can come in two pieces, and long enough to hold the whole tail that is shown.
      this.stderrBuffer = (this.stderrBuffer + text).slice(-2 * DEFAULT_RPC_STDERR_BUFFER)
    })

    child.once('error', (err) => {
      this.log.error(`[acp-client] Process error (${this.options.command}):`, err)
      if (isReplaced()) return
      void this.cleanup(`process error: ${err.message}`)
    })

    child.once('exit', (code, signal) => {
      if (isReplaced()) return
      this.exitCode = code
      this.exitSignal = signal
      if (!this.closed) {
        this.log.warn(
          `[acp-client] Process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        )
      }
    })

    child.once('close', () => {
      if (isReplaced()) return
      this.lineBuffer.flushTrailing((line) => { this.handleOutputLine(line) })
      void this.cleanup('process exited')
    })

    return Promise.resolve()
  }

  setServerRequestHandler(handler: AcpServerRequestHandler | undefined): void {
    this.serverRequestHandler = handler
  }

  private handleOutputLine(line: string): void {
    if (line.trim() === '') return

    let rawParsed: unknown
    try {
      rawParsed = JSON.parse(line) as unknown
    } catch (error) {
      this.log.warn('[acp-client] Invalid JSON from stdout:', redactStderrSecrets(line).slice(0, 200))
      this.emit('parseError', { error: String(error), raw: line.slice(0, 500) })
      return
    }

    const parsed = asRecord(rawParsed)
    if (parsed === undefined) {
      this.emit('parseError', { error: 'Expected JSON object', raw: line.slice(0, 500) })
      return
    }

    const message = getMessageMetadata(parsed)
    if (message.hasId && message.id !== undefined && (message.hasResult || message.hasError)) {
      this.handleRpcResponse(message.id, message.hasError, parsed)
      return
    }

    if (message.method !== undefined && message.hasId && message.id !== undefined && !message.hasResult && !message.hasError) {
      this.handleIncomingServerRequest({
        id: message.id,
        method: message.method,
        params: parsed.params,
      })
      return
    }

    if (message.method !== undefined && !message.hasId && !message.hasResult && !message.hasError) {
      const notification: AcpNotificationMessage = {
        method: message.method,
        params: parsed.params,
      }
      this.emit('notification', notification)
    }
  }

  private handleIncomingServerRequest(request: AcpServerRequestMessage): void {
    if (this.serverRequestHandler !== undefined) {
      const handler = this.serverRequestHandler
      void Promise.resolve()
        .then(() => handler(request))
        .then(
          (result) => {
            this.respondToServerRequest(request.id, result)
          },
          (error: unknown) => {
            if (error instanceof AcpRequestError) {
              this.respondToServerRequestError(request.id, error.message, error.code)
              return
            }
            this.respondToServerRequestError(
              request.id,
              getErrorMessage(error),
              ACP_ERROR_CODES.INTERNAL_ERROR,
            )
          },
        )
      return
    }

    if (this.listenerCount('serverRequest') > 0) {
      this.emit('serverRequest', request)
      return
    }

    this.respondToServerRequestError(
      request.id,
      `Method not found: ${request.method}`,
      ACP_ERROR_CODES.METHOD_NOT_FOUND,
    )
  }

  private handleRpcResponse(
    id: AcpJsonRpcId,
    hasError: boolean,
    parsed: JsonObject,
  ): void {
    const key = correlationKey(id)
    const pending = this.pending.get(key)
    if (pending === undefined) return

    this.pending.delete(key)
    if (pending.timeout !== undefined) clearTimeout(pending.timeout)

    if (hasError) {
      pending.reject(parseRpcError(pending.method, parsed.error, this.stderrLabel))
      return
    }

    pending.resolve(parsed.result)
  }

  async sendRequest(
    method: string,
    params?: unknown,
    requestOptions: AcpSendRequestOptions = {},
  ): Promise<JsonValue> {
    if (this.closed || this.child === null || !this.child.stdin.writable) {
      throw new AcpTransportError(`Cannot send ${method}: ${this.stderrLabel} client is not running`)
    }

    const id = this.nextId++
    const key = correlationKey(id)
    const timeoutMs = resolveTimeoutMs(requestOptions.timeoutMs, this.defaultRequestTimeoutMs)

    return new Promise<JsonValue>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | undefined
      if (timeoutMs !== null) {
        timeout = setTimeout(() => {
          this.pending.delete(key)
          reject(new AcpTimeoutError(method, timeoutMs, this.stderrLabel))
        }, timeoutMs)
      }

      this.pending.set(key, { method, timeout, resolve, reject })
      const wrote = this.writeMessage({ jsonrpc: '2.0', id, method, params })
      if (!wrote) {
        this.pending.delete(key)
        if (timeout !== undefined) clearTimeout(timeout)
        reject(new AcpTransportError(`Cannot write ${method}: ${this.stderrLabel} stdin is closed`))
      }
    })
  }

  sendNotification(method: string, params?: unknown): boolean {
    // Outgoing notifications must omit `id` entirely (required by ACP / Grok / Cursor CLIs).
    return this.writeMessage({ jsonrpc: '2.0', method, params })
  }

  respondToServerRequest(requestId: AcpJsonRpcId, result: JsonInputValue): boolean {
    return this.writeMessage({ jsonrpc: '2.0', id: requestId, result })
  }

  respondToServerRequestError(
    requestId: AcpJsonRpcId,
    message: string,
    code: number = ACP_ERROR_CODES.METHOD_NOT_FOUND,
  ): boolean {
    return this.writeMessage({ jsonrpc: '2.0', id: requestId, error: { code, message } })
  }

  cancelSession(sessionId: string): boolean {
    return this.sendNotification('session/cancel', { sessionId })
  }

  private writeMessage(msg: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): boolean {
    return writeNdjsonLine(this.child, this.closed, msg, this.log, '[acp-client]')
  }

  private buildTerminationError(reason: string, method: string): Error {
    const stderrTail = this.getStderrTail()
    let message = `${this.stderrLabel} client ${reason}: pending ${method} cancelled`
    if (stderrTail !== '') message += `\n${this.stderrLabel} stderr:\n${stderrTail}`
    if (this.exitCode !== null || this.exitSignal !== null) {
      return new AcpProcessExitedError(message, {
        code: this.exitCode,
        signal: this.exitSignal,
        stderrTail,
      })
    }
    return new AcpTransportError(message)
  }

  private cleanup(reason: string): Promise<void> {
    if (this.closed) return this.termination ?? Promise.resolve()
    this.closed = true

    for (const [key, pending] of this.pending) {
      if (pending.timeout !== undefined) clearTimeout(pending.timeout)
      pending.reject(this.buildTerminationError(reason, pending.method))
      this.pending.delete(key)
    }

    const child = this.child
    this.child = null
    this.termination = terminateRpcChild(child, this.log, '[acp-client]', EXIT_STATUS_SETTLE_MS)
    this.emit('closed', reason)
    return this.termination
  }

  getStderrTail(): string {
    return sanitizeStderrTail(this.stderrBuffer)
  }

  kill(): Promise<void> {
    return this.cleanup('killed by caller')
  }

  get isRunning(): boolean {
    return !this.closed && this.child !== null
  }
}
