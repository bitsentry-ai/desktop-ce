import { getAgentProcessRuntime } from '../process/process-runtime.js'
import type { ChildProcessWithoutNullStreams } from 'child_process'
import { EventEmitter } from 'events'
import { agentProvidersLogger as defaultLogger, type AgentProvidersLogger } from '../logger.js'
import { createCodingAgentsProcessEnv } from '../process/process-env.js'
import { terminateProcessTree } from '../process/local-process.js'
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

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const DEFAULT_MAX_STDERR_BUFFER = 8_192
const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024 // 64 MiB safety cap against runaway stdout lines.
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

function appendStderrTail(message: string, stderrTail: string, label: string): string {
  const sanitized = sanitizeStderrTail(stderrTail)
  if (sanitized === '') return message
  return `${message}\n${label} stderr:\n${sanitized}`
}

/**
 * Generic, Effect-free NDJSON JSON-RPC 2.0 client for Agent Client Protocol (ACP)
 * agents over stdio.
 */
export class AcpClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<string, PendingRequest>()
  private nextId = 1
  private stdoutRemainder = ''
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
      DEFAULT_REQUEST_TIMEOUT_MS,
    )
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    this.log = options.logger ?? defaultLogger
    this.stderrLabel = options.stderrLabel ?? 'ACP'
  }

  start(): Promise<void> {
    if (this.child !== null && !this.closed) {
      return Promise.resolve()
    }

    this.closed = false
    this.stdoutRemainder = ''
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

    child.stdin.on('error', (err) => {
      if (!this.closed) {
        this.log.warn(`[acp-client] Stdin error (${this.options.command}): ${err.message}`)
        void this.cleanup(`stdin error: ${err.message}`)
      }
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.handleStdoutChunk(chunk)
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text: string) => {
      // Redact before truncating so an 8 KiB boundary can never slice off a secret prefix (e.g. `sk-ant-`).
      this.stderrBuffer = redactStderrSecrets(this.stderrBuffer + text).slice(-DEFAULT_MAX_STDERR_BUFFER)
    })

    child.once('error', (err) => {
      this.log.error(`[acp-client] Process error (${this.options.command}):`, err)
      void this.cleanup(`process error: ${err.message}`)
    })

    child.once('exit', (code, signal) => {
      this.exitCode = code
      this.exitSignal = signal
      if (!this.closed) {
        this.log.warn(
          `[acp-client] Process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        )
      }
    })

    child.once('close', () => {
      if (this.stdoutRemainder.trim().length > 0) {
        const trailing = this.stdoutRemainder
        this.stdoutRemainder = ''
        this.handleOutputLine(trailing)
      }
      void this.cleanup('process exited')
    })

    return Promise.resolve()
  }

  setServerRequestHandler(handler: AcpServerRequestHandler | undefined): void {
    this.serverRequestHandler = handler
  }

  private handleStdoutChunk(chunk: string): void {
    const combined = this.stdoutRemainder + chunk
    const lines = combined.split(/\r?\n/)
    this.stdoutRemainder = lines.pop() ?? ''

    if (Buffer.byteLength(this.stdoutRemainder, 'utf8') > this.maxLineBytes) {
      const limitMb = Math.round(this.maxLineBytes / (1024 * 1024))
      this.log.error(`[acp-client] Stdout line exceeded ${String(limitMb)} MiB safety cap`)
      this.stdoutRemainder = ''
      void this.cleanup(`stdout line exceeded ${String(limitMb)} MiB limit`)
      return
    }

    for (const line of lines) {
      if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
        this.emit('parseError', {
          error: `ACP stdout line exceeded ${String(this.maxLineBytes)} bytes`,
          raw: line.slice(0, 500),
        })
        continue
      }
      this.handleOutputLine(line)
    }
  }

  private handleOutputLine(line: string): void {
    if (line.trim() === '') return

    let rawParsed: unknown
    try {
      rawParsed = JSON.parse(line) as unknown
    } catch (error) {
      this.log.warn('[acp-client] Invalid JSON from stdout:', line.slice(0, 200))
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
    const child = this.child
    if (this.closed || child === null || !child.stdin.writable) {
      return false
    }
    try {
      child.stdin.write(`${JSON.stringify(msg)}\n`)
      return true
    } catch (error) {
      this.log.warn('[acp-client] Failed to write message to stdin:', error)
      return false
    }
  }

  private buildTerminationError(reason: string, method: string): Error {
    const baseMessage = appendStderrTail(
      `${this.stderrLabel} client ${reason}: pending ${method} cancelled`,
      this.stderrBuffer,
      this.stderrLabel,
    )
    if (this.exitCode !== null || this.exitSignal !== null) {
      return new AcpProcessExitedError(baseMessage, {
        code: this.exitCode,
        signal: this.exitSignal,
        stderrTail: sanitizeStderrTail(this.stderrBuffer),
      })
    }
    return new AcpTransportError(baseMessage)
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

    if (child !== null) {
      child.stdout.removeAllListeners()
      child.stderr.removeAllListeners()
      this.termination = terminateProcessTree(child, {
        graceMs: EXIT_STATUS_SETTLE_MS,
      }).then((result) => {
        if (result.outcome === 'termination-unconfirmed') {
          this.log.warn(
            `[acp-client] Unable to confirm process termination (pid=${String(result.pid)})`,
          )
        }
      })
    } else {
      this.termination = Promise.resolve()
    }

    this.emit('closed', reason)
    return this.termination
  }

  getStderrTail(): string {
    return this.stderrBuffer
  }

  getSanitizedStderrTail(): string {
    return sanitizeStderrTail(this.stderrBuffer)
  }

  kill(): Promise<void> {
    return this.cleanup('killed by caller')
  }

  get isRunning(): boolean {
    return !this.closed && this.child !== null
  }
}
