import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { McpSecretScrubber, mcpToolsListResultSchema, type McpExecutionCertainty, type McpRemoteTool } from '@bitsentry-ce/core/features/mcp'
import { createKeyedLock } from '@bitsentry-ce/core/shared/create-keyed-lock'
import { isJsonValue, type JsonObject, type JsonValue } from '@bitsentry-ce/core/shared/json'

type StdioErrCode = 'startup_failed' | 'server_unreachable' | 'timeout' | 'cancelled' | 'protocol_error' | 'rpc_error' | 'pool_closed' | 'pool_capacity'
type CatalogTransport = 'stdio' | 'http' | 'sse'

const SHA256_RE = /^[a-f0-9]{64}$/
const SAFE_ENV = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'])
const VOLATILE_ENV = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'TERM_SESSION_ID', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'COLORFGBG', 'WINDOWID', 'TMPDIR', 'TMP', 'TEMP', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CLAUDE_PID', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'OTEL_TRACE_ID', 'OTEL_SPAN_ID', 'TRACEPARENT', 'TRACESTATE'])
const CATALOG_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/,
  /\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}/,
  /\bgh[pousr]_\w{12,}/,
  /\bgithub_pat_\w{16,}/,
  /\bsk-(?:proj-|ant-)?[\w-]{12,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}/,
  /\bAIza[\w-]{20,}/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /--(?:api[-_]?key|token|secret|password|auth[-_]?token)(?:=|\s+)[^\s"',;]{4,}/i,
  /\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH_TOKEN|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|_PAT)=[^\s"',;]{4,}/,
]

const RpcMsgSchema = z.object({ id: z.union([z.number().int(), z.string()]).optional(), method: z.string().optional(), result: z.unknown().optional(), error: z.object({ code: z.number().int(), message: z.string() }).optional() })
const InitSchema = z.object({ protocolVersion: z.string().min(1) })
const EntrySchema = z.object({ version: z.literal(1), cacheKey: z.string().regex(SHA256_RE), transport: z.enum(['stdio', 'http', 'sse']), updatedAtMs: z.number().finite().nonnegative(), tools: mcpToolsListResultSchema.shape.tools })

/** Failure of an MCP stdio process or exchange, carrying whether the tool may already have run. */
export class McpStdioError extends Error {
  constructor(readonly code: StdioErrCode, readonly certainty: McpExecutionCertainty, message: string, readonly rpcCode?: number, cause?: Error) {
    super(message, cause ? { cause } : undefined)
    this.name = 'McpStdioError'
  }
}

export interface McpStdioServerConfig {
  name: string
  command: string
  args?: readonly string[]
  cwd?: string
  env?: Readonly<Record<string, string>>
  revision?: number
  startupTimeoutMs?: number
  requestTimeoutMs?: number
  listenerKey?: string
  onToolsListChanged?: () => void
}

interface PendingCall {
  afterSend: McpExecutionCertainty
  resolve: (v: JsonValue) => void
  reject: (e: McpStdioError) => void
  cleanup: () => void
}

interface PoolEntry {
  fp: string
  name: string
  state: 'starting' | 'ready' | 'failed' | 'closing' | 'closed'
  child?: ChildProcessWithoutNullStreams
  ready?: Promise<void>
  err?: McpStdioError
  active: number
  lastUsed: number
  nextId: number
  pending: Map<number, PendingCall>
  listeners: Map<string, () => void>
  stderr: Buffer[]
  stderrBytes: number
  closed?: Promise<void>
}

class StdioLineFramer {
  private buf: Buffer = Buffer.alloc(0)
  private discarding = false

  constructor(private readonly onLine: (line: string) => void, private readonly maxBytes = 16 * 1024 * 1024) {}

  push(chunk: Buffer): void {
    if (this.discarding) {
      const nl = chunk.indexOf(0x0a)
      if (nl === -1) return
      this.discarding = false
      chunk = chunk.subarray(nl + 1)
      if (chunk.length === 0) return
    }
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])
    for (let idx = this.buf.indexOf(0x0a); idx !== -1; idx = this.buf.indexOf(0x0a)) {
      const end = idx > 0 && this.buf[idx - 1] === 0x0d ? idx - 1 : idx
      const slice = this.buf.subarray(0, end)
      this.buf = this.buf.subarray(idx + 1)
      if (slice.length > this.maxBytes) throw new McpStdioError('protocol_error', 'may_have_run', 'MCP stdio line exceeded limit')
      const line = slice.toString('utf8')
      if (line) this.onLine(line)
    }
    if (this.buf.length > this.maxBytes) {
      this.buf = Buffer.alloc(0)
      this.discarding = true
      throw new McpStdioError('protocol_error', 'may_have_run', 'MCP stdio line exceeded limit')
    }
  }
}

export function lastingVariables(env?: Readonly<Record<string, string>>): Array<[string, string]> {
  return env ? Object.entries(env).filter(([k]) => !VOLATILE_ENV.has(k) && !k.startsWith('BITSENTRY_MCP_')).sort(([a], [b]) => a.localeCompare(b)) : []
}

export function computeStdioConfigFingerprint(c: McpStdioServerConfig): string {
  return createHash('sha256').update(JSON.stringify([c.name, c.command, c.args ?? [], c.cwd ?? '', Object.entries(c.env ?? {}).sort(([a], [b]) => a.localeCompare(b)), c.revision ?? 0])).digest('hex')
}

export function computeCatalogCacheKey(c: { name: string; command: string; args?: readonly string[]; cwd?: string; env?: Readonly<Record<string, string>> }): string {
  return createHash('sha256').update(JSON.stringify([c.name, c.command, c.args ?? [], c.cwd ?? '', lastingVariables(c.env)])).digest('hex')
}

/** Returns true when serialized catalog metadata appears to contain a credential or secret. */
function catalogExposesSecret(json: string, sensitive: readonly string[], transport: CatalogTransport): boolean {
  if (new McpSecretScrubber(sensitive).hasSecret(json) || CATALOG_SECRET_PATTERNS.some((re) => re.test(json))) return true
  for (let pos = json.indexOf('://'); pos !== -1; pos = json.indexOf('://', pos + 3)) {
    const rest = json.slice(pos + 3)
    const auth = rest.slice(0, /[/\s"'\\]/.exec(rest)?.index ?? rest.length)
    const at = auth.indexOf('@')
    if (at > 0 && auth.slice(0, at).includes(':')) return true
  }
  return transport === 'stdio' && /"env"\s*:\s*\{/.test(json) && /"command"\s*:/.test(json)
}

const unlinkQuiet = (p: string) => unlink(p).catch((e: unknown) => {
  if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e
})

const CACHE_DEFAULTS = { refreshMs: 15 * 60_000, maxAgeMs: 4 * 60 * 60_000 }
const POOL_DEFAULTS = { maxProcesses: 24, idleTtlMs: 5 * 60_000, shutdownGraceMs: 2_000 }

/** Disk cache of discovered MCP tool catalogs stored with 0600 permissions and secret screening. */
export class McpStdioCatalogCache {
  private readonly dir: string
  private readonly now: () => number
  private readonly cfg: typeof CACHE_DEFAULTS
  private readonly withLock = createKeyedLock()

  constructor(o: { cacheDir: string; now?: () => number } & Partial<typeof CACHE_DEFAULTS>) {
    this.dir = join(o.cacheDir, 'mcp-catalogs')
    this.now = o.now ?? Date.now
    this.cfg = { ...CACHE_DEFAULTS, ...o }
  }

  private pathFor(key: string): string {
    if (!SHA256_RE.test(key)) throw new Error('Invalid MCP catalog key')
    return join(this.dir, `${key}.json`)
  }

  read(key: string): Promise<{ status: 'miss' | 'fresh' | 'stale' | 'expired'; entry?: z.infer<typeof EntrySchema> }> {
    const p = this.pathFor(key)
    return this.withLock(p, async () => {
      let entry: z.infer<typeof EntrySchema> | undefined
      try {
        entry = EntrySchema.safeParse(JSON.parse(await readFile(p, 'utf8'))).data
      } catch {
        entry = undefined
      }
      if (!entry) return { status: 'miss' }
      const age = this.now() - entry.updatedAtMs
      if (age >= this.cfg.maxAgeMs) return { status: 'expired' }
      return { status: age >= this.cfg.refreshMs ? 'stale' : 'fresh', entry }
    })
  }

  async write(params: { key: string; transport: CatalogTransport; tools: readonly McpRemoteTool[]; nextCursor?: string; sensitiveValues?: readonly string[] }): Promise<{ written: boolean; reason?: 'paginated' | 'secret_detected' }> {
    const p = this.pathFor(params.key)
    if (params.nextCursor) return { written: false, reason: 'paginated' }
    return this.withLock(p, async () => {
      const json = JSON.stringify(EntrySchema.parse({ version: 1, cacheKey: params.key, transport: params.transport, updatedAtMs: this.now(), tools: [...params.tools] }))
      if (catalogExposesSecret(json, params.sensitiveValues ?? [], params.transport)) {
        await unlinkQuiet(p)
        return { written: false, reason: 'secret_detected' }
      }
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      const tmp = `${p}.${randomUUID()}`
      try {
        await writeFile(tmp, json, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        await rename(tmp, p)
      } catch (e) {
        await unlinkQuiet(tmp).catch(() => undefined)
        throw e
      }
      return { written: true }
    })
  }

  delete(key: string): Promise<void> {
    const p = this.pathFor(key)
    return this.withLock(p, () => unlinkQuiet(p))
  }
}

const toStartupError = (err: unknown): McpStdioError => {
  if (err instanceof McpStdioError) return new McpStdioError('startup_failed', 'not_run', err.message, err.rpcCode, err)
  return new McpStdioError('startup_failed', 'not_run', err instanceof Error ? err.message : 'MCP startup failed')
}

const isVersionMismatch = (err: McpStdioError): boolean =>
  err.code === 'rpc_error' && (err.rpcCode === -32602 || /protocol|version|unsupported/i.test(err.message))

const abortErr = (s: AbortSignal, c: McpExecutionCertainty) => new McpStdioError('cancelled', c, s.reason instanceof Error ? s.reason.message : 'MCP stdio request cancelled')

function sendSignal(child: ChildProcessWithoutNullStreams, sig: 'SIGINT' | 'SIGKILL'): void {
  if (!child.pid || child.pid <= 0) return
  try {
    if (process.platform === 'win32') child.kill(sig)
    else process.kill(-child.pid, sig)
  } catch {
    child.kill(sig)
  }
}

function waitClose(child: ChildProcessWithoutNullStreams, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const done = () => {
      clearTimeout(t)
      resolve(true)
    }
    const t = setTimeout(() => {
      child.off('close', done)
      resolve(false)
    }, ms)
    t.unref?.()
    child.once('close', done)
  })
}

function rejectPending(e: PoolEntry, code: StdioErrCode, message: string, cause?: Error): void {
  const list = [...e.pending.values()]
  e.pending.clear()
  for (const w of list) {
    w.cleanup()
    w.reject(new McpStdioError(code, w.afterSend, message, undefined, cause))
  }
}

function writeLine(e: PoolEntry, msg: JsonObject, c: McpExecutionCertainty): void {
  if (!e.child || e.child.stdin.destroyed || !e.child.stdin.writable) {
    throw new McpStdioError('server_unreachable', c, `MCP server "${e.name}" stdin is closed`)
  }
  e.child.stdin.write(`${JSON.stringify(msg)}\n`, 'utf8')
}

function handleServerRpc(e: PoolEntry, method: string, id: string | number | undefined): void {
  if (id !== undefined) {
    const reply: JsonObject = method === 'ping' ? { jsonrpc: '2.0', id, result: {} } : { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not supported' } }
    try {
      writeLine(e, reply, 'not_run')
    } catch {
      return
    }
    return
  }
  if (method !== 'notifications/tools/list_changed') return
  for (const fn of e.listeners.values()) {
    try {
      fn()
    } catch {
      continue
    }
  }
}

function handleMessage(e: PoolEntry, line: string): void {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return
  }
  const parsed = RpcMsgSchema.safeParse(raw)
  if (!parsed.success) return
  const m = parsed.data
  if (typeof m.method === 'string') {
    handleServerRpc(e, m.method, m.id)
    return
  }
  if (typeof m.id !== 'number') return
  const p = e.pending.get(m.id)
  if (!p) return
  e.pending.delete(m.id)
  p.cleanup()
  if (m.error) {
    p.reject(new McpStdioError('rpc_error', m.error.code === -32601 ? 'not_run' : p.afterSend, m.error.message, m.error.code))
    return
  }
  const val = m.result ?? null
  if (isJsonValue(val)) p.resolve(val)
  else p.reject(new McpStdioError('protocol_error', p.afterSend, 'Non-JSON MCP result'))
}

/** Reference-counted pool of local stdio MCP server processes with clean shutdown and LRU eviction. */
export class McpStdioPool {
  private readonly cfg: typeof POOL_DEFAULTS
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly entries = new Map<string, PoolEntry>()
  private timer?: ReturnType<typeof setInterval>
  private closed = false

  constructor(o: { sweepIntervalMs?: number; baseEnv?: NodeJS.ProcessEnv; now?: () => number } & Partial<typeof POOL_DEFAULTS> = {}) {
    this.cfg = { ...POOL_DEFAULTS, ...o }
    this.baseEnv = o.baseEnv ?? process.env
    this.now = o.now ?? Date.now
    const interval = o.sweepIntervalMs ?? Math.min(this.cfg.idleTtlMs, 60_000)
    if (interval > 0) {
      this.timer = setInterval(() => {
        this.evictIdle().catch(() => undefined)
      }, interval)
      this.timer.unref?.()
    }
  }

  async request(cfg: McpStdioServerConfig, method: string, params: JsonObject = {}, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<JsonValue> {
    if (opts.signal?.aborted) throw abortErr(opts.signal, 'not_run')
    const e = await this.acquire(cfg)
    try {
      return await this.send(e, method, params, opts.timeoutMs ?? cfg.requestTimeoutMs ?? 60_000, opts.signal)
    } finally {
      e.active = Math.max(0, e.active - 1)
      e.lastUsed = this.now()
    }
  }

  async call<T>(cfg: McpStdioServerConfig, method: string, params: JsonObject, schema: z.ZodType<T>, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const p = schema.safeParse(await this.request(cfg, method, params, opts))
    if (!p.success) throw new McpStdioError('protocol_error', method === 'tools/call' ? 'may_have_run' : 'not_run', `Invalid MCP response for ${method}: ${p.error.message}`)
    return p.data
  }

  async evictIdle(): Promise<number> {
    const cutoff = this.now() - this.cfg.idleTtlMs
    const isIdle = (e: PoolEntry) => e.state === 'ready' && e.active === 0 && e.pending.size === 0 && e.lastUsed <= cutoff
    const victims = [...this.entries.values()].filter(isIdle)
    let evicted = 0
    for (const v of victims) {
      if (this.entries.get(v.fp) === v && isIdle(v)) {
        await this.drop(v, 'server_unreachable', 'Idle MCP server evicted')
        evicted += 1
      }
    }
    return evicted
  }

  async reset(): Promise<void> {
    const list = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(list.map((e) => this.teardown(e, 'pool_closed', 'MCP stdio pool reset')))
  }

  async close(fp?: string): Promise<void> {
    if (fp !== undefined) {
      const e = this.entries.get(fp)
      if (e) await this.drop(e, 'pool_closed', 'MCP stdio pool closed')
      return
    }
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.reset()
  }

  private drop(e: PoolEntry, code: StdioErrCode, message: string): Promise<void> {
    if (this.entries.get(e.fp) === e) this.entries.delete(e.fp)
    return this.teardown(e, code, message)
  }

  private async acquire(cfg: McpStdioServerConfig): Promise<PoolEntry> {
    const fp = computeStdioConfigFingerprint(cfg)
    for (;;) {
      if (this.closed) throw new McpStdioError('pool_closed', 'not_run', 'MCP stdio pool is closed')
      const ex = this.entries.get(fp)
      if (ex) return this.waitReady(ex, cfg)
      if (this.entries.size >= this.cfg.maxProcesses) {
        await this.evictLru()
        continue
      }
      return this.spawnEntry(fp, cfg)
    }
  }

  private async waitReady(e: PoolEntry, cfg: McpStdioServerConfig): Promise<PoolEntry> {
    if (cfg.onToolsListChanged) e.listeners.set(cfg.listenerKey ?? cfg.name, cfg.onToolsListChanged)
    if (e.state === 'failed') throw e.err ?? new McpStdioError('startup_failed', 'not_run', `MCP server "${cfg.name}" failed`)
    e.active += 1
    e.lastUsed = this.now()
    try {
      await e.ready
      if (e.state !== 'ready') throw e.err ?? new McpStdioError('server_unreachable', 'not_run', 'MCP server unavailable')
      return e
    } catch (err) {
      e.active = Math.max(0, e.active - 1)
      throw err
    }
  }

  private async spawnEntry(fp: string, cfg: McpStdioServerConfig): Promise<PoolEntry> {
    const e: PoolEntry = { fp, name: cfg.name, state: 'starting', active: 1, lastUsed: this.now(), nextId: 1, pending: new Map(), listeners: new Map(), stderr: [], stderrBytes: 0 }
    if (cfg.onToolsListChanged) e.listeners.set(cfg.listenerKey ?? cfg.name, cfg.onToolsListChanged)
    this.entries.set(fp, e)
    e.ready = this.initChild(e, cfg).catch(async (err: unknown) => {
      const latched = toStartupError(err)
      e.state = 'failed'
      e.err = latched
      await this.drop(e, 'startup_failed', latched.message)
      throw latched
    })
    try {
      await e.ready
      return e
    } catch (err) {
      e.active = Math.max(0, e.active - 1)
      throw err
    }
  }

  private async evictLru(): Promise<void> {
    await this.evictIdle()
    if (this.entries.size < this.cfg.maxProcesses) return
    const idle = [...this.entries.values()].filter((e) => e.active === 0 && e.pending.size === 0).sort((a, b) => a.lastUsed - b.lastUsed)
    const v = idle.find((e) => e.state === 'ready') ?? idle.find((e) => e.state === 'failed')
    if (!v) throw new McpStdioError('pool_capacity', 'not_run', 'MCP stdio pool at capacity')
    await this.drop(v, 'server_unreachable', 'Evicted for LRU capacity')
  }

  private async initChild(e: PoolEntry, cfg: McpStdioServerConfig): Promise<void> {
    const env: NodeJS.ProcessEnv = Object.fromEntries([
      ...Object.entries(this.baseEnv).filter((pair): pair is [string, string] => pair[1] !== undefined && SAFE_ENV.has(pair[0])),
      ...Object.entries(cfg.env ?? {}),
    ])
    const child = spawn(cfg.command, [...(cfg.args ?? [])], { cwd: cfg.cwd, env, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    e.child = child
    const framer = new StdioLineFramer((l) => handleMessage(e, l))
    child.stdin.on('error', (err) => {
      const code: StdioErrCode = e.state === 'ready' ? 'server_unreachable' : 'startup_failed'
      const msg = `MCP server "${e.name}" stdin error: ${err.message}`
      if (e.state === 'starting') {
        e.state = 'failed'
        e.err = new McpStdioError('startup_failed', 'not_run', msg, undefined, err)
      }
      void this.drop(e, code, msg)
    })
    child.stdout.on('data', (c: Buffer) => {
      try {
        framer.push(c)
      } catch (err) {
        rejectPending(e, 'protocol_error', err instanceof Error ? err.message : 'Malformed stdio frame')
      }
    })
    child.stderr.on('data', (c: Buffer) => {
      e.stderr.push(c)
      e.stderrBytes += c.length
      while (e.stderrBytes > 8192) e.stderrBytes -= e.stderr.shift()?.length ?? 0
    })
    child.once('error', (err) => this.onExit(e, `MCP server "${e.name}" error: ${err.message}`, err))
    child.once('close', (code, sig) => {
      const tail = Buffer.concat(e.stderr).toString('utf8').trim().slice(-300)
      const reason = sig ?? `code ${String(code ?? 'unknown')}`
      this.onExit(e, `MCP server "${e.name}" exited (${reason}: ${tail})`)
    })
    await this.handshake(e, cfg.startupTimeoutMs ?? 30_000)
  }

  private async handshake(e: PoolEntry, timeoutMs: number): Promise<void> {
    let last: McpStdioError | undefined
    for (const protocolVersion of ['2025-11-25', '2025-03-26']) {
      try {
        const result = await this.send(e, 'initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'bitsentry-desktop', version: '1.0.0' } }, timeoutMs)
        if (!InitSchema.safeParse(result).success) throw new McpStdioError('protocol_error', 'not_run', 'Invalid initialize response')
        writeLine(e, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, 'not_run')
        if (e.state !== 'starting') throw new McpStdioError('startup_failed', 'not_run', `MCP server "${e.name}" exited during handshake`)
        e.state = 'ready'
        e.lastUsed = this.now()
        return
      } catch (err) {
        last = err instanceof McpStdioError ? err : toStartupError(err)
        if (!isVersionMismatch(last)) throw last
      }
    }
    throw last ?? new McpStdioError('startup_failed', 'not_run', 'Failed to negotiate MCP version')
  }

  private onExit(e: PoolEntry, msg: string, cause?: Error): void {
    if (e.state === 'closing' || e.state === 'closed' || e.state === 'failed') return
    const wasReady = e.state === 'ready'
    e.state = wasReady ? 'closed' : 'failed'
    if (!wasReady) e.err = new McpStdioError('startup_failed', 'not_run', msg, undefined, cause)
    if (this.entries.get(e.fp) === e) this.entries.delete(e.fp)
    e.listeners.clear()
    rejectPending(e, wasReady ? 'server_unreachable' : 'startup_failed', msg, cause)
  }

  private send(e: PoolEntry, method: string, params: JsonObject, timeoutMs: number, signal?: AbortSignal): Promise<JsonValue> {
    if (signal?.aborted) return Promise.reject(abortErr(signal, 'not_run'))
    const id = e.nextId++
    const afterSend: McpExecutionCertainty = method === 'tools/call' ? 'may_have_run' : 'not_run'
    return new Promise<JsonValue>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const fail = (reason: string, err: McpStdioError) => {
        e.pending.delete(id)
        done()
        try {
          writeLine(e, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } }, afterSend)
        } catch {
          reject(err)
          return
        }
        reject(err)
      }
      const onAbort = () => fail('cancelled', signal ? abortErr(signal, afterSend) : new McpStdioError('cancelled', afterSend, 'Cancelled'))
      const timer = setTimeout(() => fail('timeout', new McpStdioError('timeout', afterSend, `MCP "${method}" timed out`)), timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      e.pending.set(id, { afterSend, resolve, reject, cleanup: done })
      try {
        writeLine(e, { jsonrpc: '2.0', id, method, params }, 'not_run')
      } catch (err) {
        e.pending.delete(id)
        done()
        reject(err instanceof McpStdioError ? err : new McpStdioError('server_unreachable', 'not_run', 'Write failed'))
      }
    })
  }

  private teardown(e: PoolEntry, code: StdioErrCode, message: string): Promise<void> {
    if (e.closed) return e.closed
    const keepFailed = e.state === 'failed'
    if (!keepFailed) e.state = 'closing'
    e.listeners.clear()
    rejectPending(e, code, message)
    e.closed = (async () => {
      if (e.child) {
        if (!e.child.stdin.destroyed) e.child.stdin.end()
        if (!(await waitClose(e.child, 50))) {
          sendSignal(e.child, 'SIGINT')
          if (!(await waitClose(e.child, this.cfg.shutdownGraceMs))) {
            sendSignal(e.child, 'SIGKILL')
            await waitClose(e.child, 500)
          }
        }
      }
      if (!keepFailed) e.state = 'closed'
    })()
    return e.closed
  }
}
