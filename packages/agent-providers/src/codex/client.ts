import { getAgentProcessRuntime } from '../process/process-runtime.js'
import type { ChildProcessWithoutNullStreams } from 'child_process'
import { EventEmitter } from 'events'
import path from 'path'
import { agentProvidersLogger as defaultLogger, type AgentProvidersLogger } from '../logger.js'
import { terminateProcessTree } from '../process/local-process.js'
import { createCodingAgentsProcessEnv } from '../process/process-env.js'
import { sanitizeStderrTail } from '../process/stderr.js'
import { asRecord, asString, type JsonObject, type JsonValue } from '../types.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const MAX_STDERR_BUFFER = 8_192
const MAX_LINE_BYTES = 64 * 1024 * 1024 // 64 MiB safety cap against runaway stdout lines.
const DEFAULT_ORIGINATOR = 'bitsentry_desktop'

const METHOD_TIMEOUT_MS = new Map<string, number>([
  ['initialize', 20_000],
  ['account/read', 15_000],
  ['model/list', 15_000],
  ['thread/start', 30_000],
  ['thread/resume', 30_000],
  ['thread/unsubscribe', 10_000],
  ['turn/start', 60_000],
  ['turn/steer', 30_000],
  ['turn/interrupt', 15_000],
])

export type JsonRpcId = string | number

interface PendingRequest {
  method: string
  timeout: ReturnType<typeof setTimeout>
  resolve: (value: JsonValue | undefined) => void
  reject: (error: Error) => void
}

interface JsonRpcRequest {
  id: JsonRpcId
  method: string
  params?: unknown
}

interface JsonRpcNotification {
  method: string
  params?: unknown
}

interface JsonRpcResponse {
  id: JsonRpcId
  result?: unknown
  error?: { code: number; message: string }
}

export interface CodexClientInfo {
  name: string
  title?: string
  version: string
}

export interface CodexAppServerClientOptions {
  requestTimeoutMs?: number
  home?: string
  /** Environment the app-server starts from. Defaults to `createCodingAgentsProcessEnv(process.env)`. */
  env?: NodeJS.ProcessEnv
  clientInfo?: CodexClientInfo
  originator?: string
  optOutNotificationMethods?: string[]
  logger?: AgentProvidersLogger
}

function resolveRequestTimeoutMs(value: number | undefined, method?: string): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  return (method === undefined ? undefined : METHOD_TIMEOUT_MS.get(method)) ?? DEFAULT_REQUEST_TIMEOUT_MS
}

function readJsonRpcId(value: unknown): JsonRpcId | undefined {
  if (typeof value === 'number' || typeof value === 'string') return value
  return undefined
}

function readPositiveTimeout(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return value
}

function correlationKey(id: JsonRpcId): string {
  return typeof id === 'number' ? `n:${String(id)}` : `s:${id}`
}

export class CodexAppServerClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<string, PendingRequest>()
  private nextId = 1
  private stdoutRemainder = ''
  private stderrBuffer = ''
  private stderrLength = 0
  private closed = false
  private termination: Promise<void> | null = null
  private readonly explicitTimeoutMs: number | undefined
  private readonly home: string | undefined
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly clientInfo: CodexClientInfo
  private readonly originator: string
  private readonly optOutNotificationMethods: string[]
  private readonly log: AgentProvidersLogger

  constructor(
    private readonly binaryPath: string,
    private readonly cwd: string,
    private readonly extraArgs: string[] = [],
    options: CodexAppServerClientOptions = {},
  ) {
    super()
    this.explicitTimeoutMs = readPositiveTimeout(options.requestTimeoutMs)
    this.home = options.home
    this.env = options.env
    this.clientInfo = options.clientInfo ?? {
      name: 'bitsentry_desktop',
      title: 'BitSentry Desktop',
      version: '0.1.0',
    }
    this.originator = options.originator ?? options.clientInfo?.name ?? DEFAULT_ORIGINATOR
    this.optOutNotificationMethods = options.optOutNotificationMethods ?? ['turn/diff/updated']
    this.log = options.logger ?? defaultLogger
  }

  async start(): Promise<void> {
    const args = [...this.extraArgs, 'app-server']
    const env = { ...(this.env ?? createCodingAgentsProcessEnv(process.env)) }
    if (this.home !== undefined) {
      env.HOME = this.home
      env.CODEX_HOME = path.join(this.home, '.codex')
    }
    if (env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE === undefined) {
      env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = this.originator
    }

    const child = getAgentProcessRuntime().spawn(this.binaryPath, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      // POSIX process group so termination reaches Codex's own children.
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32',
      env,
    })
    this.child = child

    child.stdin.on('error', (err) => {
      if (!this.closed) {
        this.log.warn(`[codex-app-server] Stdin error: ${err.message}`)
        void this.cleanup(`stdin error: ${err.message}`)
      }
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.handleStdoutChunk(chunk)
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text: string) => {
      this.stderrLength += text.length
      this.stderrBuffer = (this.stderrBuffer + text).slice(-MAX_STDERR_BUFFER)
    })

    child.once('error', (err) => {
      this.log.error('[codex-app-server] Process error:', err)
      void this.cleanup('process error')
    })

    child.once('exit', (code, signal) => {
      if (!this.closed) {
        this.log.warn(
          `[codex-app-server] Process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        )
      }
      if (this.stdoutRemainder.trim().length > 0) {
        const trailing = this.stdoutRemainder
        this.stdoutRemainder = ''
        this.handleOutputLine(trailing)
      }
      void this.cleanup('process exited')
    })

    await this.sendRequestWithTimeout(
      'initialize',
      {
        clientInfo: this.clientInfo,
        capabilities: {
          experimentalApi: true,
          optOutNotificationMethods: this.optOutNotificationMethods,
        },
      },
      resolveRequestTimeoutMs(this.explicitTimeoutMs, 'initialize'),
    )

    this.writeMessage({ method: 'initialized' })
  }

  private handleStdoutChunk(chunk: string): void {
    const combined = this.stdoutRemainder + chunk
    const lines = combined.split(/\r?\n/)
    this.stdoutRemainder = lines.pop() ?? ''

    if (Buffer.byteLength(this.stdoutRemainder, 'utf8') > MAX_LINE_BYTES) {
      this.log.error('[codex-app-server] Stdout line exceeded 64 MiB safety cap')
      this.stdoutRemainder = ''
      void this.cleanup('stdout line exceeded 64 MiB limit')
      return
    }

    for (const line of lines) {
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        this.emit('parseError', { error: 'Line exceeded 64 MiB limit', raw: line.slice(0, 500) })
        continue
      }
      this.handleOutputLine(line)
    }
  }

  private parseOutputLine(line: string): JsonObject | undefined {
    if (line.trim().length === 0) return undefined
    try {
      const parsed = asRecord(JSON.parse(line) as unknown)
      if (parsed !== undefined) return parsed
      this.emit('parseError', { error: 'Expected JSON object', raw: line.slice(0, 500) })
      this.log.warn('[codex-app-server] Non-object JSON from stdout:', line.slice(0, 200))
    } catch (error) {
      this.log.warn('[codex-app-server] Invalid JSON from stdout:', line.slice(0, 200))
      this.emit('parseError', { error: String(error), raw: line.slice(0, 500) })
    }
    return undefined
  }

  private handleResponse(parsed: JsonObject, id: JsonRpcId, hasError: boolean): void {
    const key = correlationKey(id)
    const pending = this.pending.get(key)
    if (pending === undefined) return
    this.pending.delete(key)
    clearTimeout(pending.timeout)
    if (!hasError) {
      pending.resolve(parsed.result)
      return
    }
    const error = asRecord(parsed.error)
    const message = asString(error?.message) ?? `Codex RPC error for ${pending.method}`
    pending.reject(new Error(message))
  }

  private handleOutputLine(line: string): void {
    const parsed = this.parseOutputLine(line)
    if (parsed === undefined) return
    const id = readJsonRpcId(parsed.id)
    const hasResult = 'result' in parsed
    const hasError = 'error' in parsed
    const method = asString(parsed.method)
    if (id !== undefined && (hasResult || hasError)) {
      this.handleResponse(parsed, id, hasError)
      return
    }
    if (method === undefined || hasResult || hasError) return
    if (id !== undefined) {
      this.emit('serverRequest', { id, method, params: parsed.params })
      return
    }
    this.emit('notification', { method, params: parsed.params })
  }

  async sendRequest(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<JsonValue | undefined> {
    return this.sendRequestWithTimeout(
      method,
      params,
      resolveRequestTimeoutMs(timeoutMs ?? this.explicitTimeoutMs, method),
    )
  }

  private async sendRequestWithTimeout(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<JsonValue | undefined> {
    if (this.closed || this.child?.stdin.writable !== true) {
      throw new Error(`Cannot send ${method}: Codex app-server is not running`)
    }

    const id = this.nextId++
    const key = correlationKey(id)
    return new Promise<JsonValue | undefined>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(key)
        reject(new Error(`Codex RPC ${method} timed out after ${String(timeoutMs / 1000)}s`))
      }, timeoutMs)

      this.pending.set(key, { method, timeout, resolve, reject })
      const request: JsonRpcRequest = { id, method, params }
      if (!this.writeMessage(request)) {
        this.pending.delete(key)
        clearTimeout(timeout)
        reject(new Error(`Cannot write ${method}: Codex app-server stdin is closed`))
      }
    })
  }

  respondToServerRequest(requestId: JsonRpcId, result: unknown): boolean {
    return this.writeMessage({ id: requestId, result })
  }

  respondToServerRequestError(requestId: JsonRpcId, message: string, code = -32601): boolean {
    return this.writeMessage({ id: requestId, error: { code, message } })
  }

  private writeMessage(msg: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): boolean {
    if (this.closed || this.child?.stdin.writable !== true) return false
    try {
      this.child.stdin.write(`${JSON.stringify(msg)}\n`)
      return true
    } catch (error) {
      this.log.warn('[codex-app-server] Failed to write message to stdin:', error)
      return false
    }
  }

  private cleanup(reason: string): Promise<void> {
    if (this.closed) return this.termination ?? Promise.resolve()
    this.closed = true

    for (const [key, pending] of this.pending) {
      clearTimeout(pending.timeout)
      pending.reject(new Error(`Codex app-server ${reason}: pending ${pending.method} cancelled`))
      this.pending.delete(key)
    }

    const child = this.child
    this.child = null

    if (child !== null) {
      child.stdout.removeAllListeners()
      child.stderr.removeAllListeners()
      this.termination = terminateProcessTree(child).then((result) => {
        if (result.outcome === 'termination-unconfirmed') {
          this.log.warn(
            `[codex-app-server] Unable to confirm process termination (pid=${String(result.pid)})`,
          )
        }
      })
    } else {
      this.termination = Promise.resolve()
    }

    this.emit('closed', reason)
    return this.termination
  }

  /** Position to pass to `getStderrTail` so a reused process reports only newer output. */
  stderrMark(): number {
    return this.stderrLength
  }

  getStderrTail(since = 0): string {
    const unread = this.stderrLength - since
    return sanitizeStderrTail(
      this.stderrBuffer.slice(Math.max(0, this.stderrBuffer.length - unread)),
    )
  }

  kill(): Promise<void> {
    return this.cleanup('killed by caller')
  }

  get isRunning(): boolean {
    return !this.closed && this.child !== null
  }
}

export interface CodexListedModel {
  id: string
  displayName?: string
  description?: string
  hidden?: boolean
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: string[]
  isDefault?: boolean
}

function parseSupportedReasoningEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value
    .map((entry) => asString(asRecord(entry)?.reasoningEffort) ?? asString(entry))
    .filter((item): item is string => item !== undefined)
}

function parseCodexModelEntry(raw: unknown): CodexListedModel | null {
  const record = asRecord(raw)
  const id = asString(record?.model) ?? asString(record?.id)
  if (record === undefined || id === undefined) return null
  return {
    id,
    displayName: asString(record.displayName),
    description: asString(record.description),
    hidden: record.hidden === true,
    defaultReasoningEffort: asString(record.defaultReasoningEffort),
    supportedReasoningEfforts: parseSupportedReasoningEfforts(record.supportedReasoningEfforts),
    isDefault: record.isDefault === true,
  }
}

interface CodexModelListParams {
  includeHidden?: true
  cursor?: string
}

/**
 * Fetches all Codex models via cursor-paginated `model/list` RPC calls
 * (matching T3 Code `CodexAppServerClient.listModels`).
 */
export async function listCodexModels(
  client: CodexAppServerClient,
  options: { includeHidden?: boolean; maxPages?: number } = {},
): Promise<CodexListedModel[]> {
  const maxPages = options.maxPages ?? 20
  const models: CodexListedModel[] = []
  const seenIds = new Set<string>()
  let cursor: string | undefined

  for (let page = 0; page < maxPages; page += 1) {
    const params: CodexModelListParams = {
      ...(options.includeHidden === true ? { includeHidden: true } : {}),
      ...(cursor === undefined ? {} : { cursor }),
    }
    const response = asRecord(await client.sendRequest('model/list', params))
    const data = Array.isArray(response?.data) ? response.data : []
    for (const raw of data) {
      const parsed = parseCodexModelEntry(raw)
      if (parsed !== null && !seenIds.has(parsed.id)) {
        seenIds.add(parsed.id)
        models.push(parsed)
      }
    }

    const nextCursor = asString(response?.nextCursor)
    if (nextCursor === undefined || nextCursor === cursor) break
    cursor = nextCursor
  }

  return models
}
