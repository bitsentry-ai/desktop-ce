import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { mcpToolsListResultSchema, type McpExecutionCertainty, type McpRemoteTool } from '@bitsentry-ce/core/features/mcp'
import { createKeyedLock } from '@bitsentry-ce/core/shared/create-keyed-lock'
import { isJsonValue, type JsonObject, type JsonValue } from '@bitsentry-ce/core/shared/json'

type StdioErrCode = 'startup_failed' | 'server_unreachable' | 'timeout' | 'cancelled' | 'protocol_error' | 'rpc_error' | 'pool_closed' | 'pool_capacity'
type CatalogTransport = 'stdio' | 'http' | 'sse'
const SHA256_RE = /^[a-f0-9]{64}$/
const SAFE_ENV = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'])
const VOLATILE_ENV = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'TERM_SESSION_ID', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'COLORFGBG', 'WINDOWID', 'TMPDIR', 'TMP', 'TEMP', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CLAUDE_PID', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'OTEL_TRACE_ID', 'OTEL_SPAN_ID', 'TRACEPARENT', 'TRACESTATE'])
const SECRET_RES = [/(?:^|[\s"'[,])--?(?:header|[\w-]{0,32}(?:key|token|password|passwd|secret|auth|bearer|pat))(?:=|\s+)\S/i, /[?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|auth|bearer|pat)=[^&\s"']+/i, /\b\w*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH_TOKEN|ACCESS_KEY|PRIVATE_KEY|BEARER|CREDENTIAL|_PAT)\w*(?:"\s*:\s*"|=)[^\s"',;]{4,}/, /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/, /\bsk-[\w-]{12,}/, /\bgh[pousr]_[A-Za-z0-9]{16,}/, /\bgithub_pat_\w{20,}/, /\bxox[baprs]-[A-Za-z0-9-]{10,}/, /\bAIza[\w-]{20,}/, /\bAKIA[0-9A-Z]{16}\b/]
const RpcMsgSchema = z.object({ id: z.union([z.number().int(), z.string()]).optional(), method: z.string().optional(), result: z.unknown().optional(), error: z.object({ code: z.number().int(), message: z.string() }).optional() })
const InitSchema = z.object({ protocolVersion: z.string().min(1) })
const EntrySchema = z.object({ version: z.literal(1), cacheKey: z.string().regex(SHA256_RE), transport: z.enum(['stdio', 'http', 'sse']), revision: z.number().int().nonnegative(), updatedAtMs: z.number().finite().nonnegative(), tools: mcpToolsListResultSchema.shape.tools.min(1) })
export class McpStdioError extends Error {
  constructor(readonly code: StdioErrCode, readonly certainty: McpExecutionCertainty, message: string, readonly rpcCode?: number, cause?: Error) { super(message, cause ? { cause } : undefined); this.name = 'McpStdioError' }
}
export interface McpStdioServerConfig { name: string; command: string; args?: readonly string[]; cwd?: string; env?: Readonly<Record<string, string>>; revision?: number; startupTimeoutMs?: number; requestTimeoutMs?: number; onToolsListChanged?: () => void }
interface PoolEntry { fp: string; name: string; state: 'starting' | 'ready' | 'failed' | 'closing' | 'closed'; child?: ChildProcessWithoutNullStreams; ready?: Promise<void>; err?: McpStdioError; active: number; lastUsed: number; nextId: number; pending: Map<number, { resolve: (v: JsonValue) => void; reject: (e: McpStdioError) => void; cleanup: () => void }>; listeners: Set<() => void>; stderr: Buffer[]; stderrBytes: number; closed?: Promise<void> }
class StdioLineFramer {
  private buf: Buffer = Buffer.alloc(0)
  constructor(private readonly onLine: (line: string) => void, private readonly maxBytes = 16 * 1024 * 1024) {}
  push(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])
    for (let idx = this.buf.indexOf(0x0a); idx !== -1; idx = this.buf.indexOf(0x0a)) {
      const end = idx > 0 && this.buf[idx - 1] === 0x0d ? idx - 1 : idx
      if (end > this.maxBytes) { this.buf = this.buf.subarray(idx + 1); throw new McpStdioError('protocol_error', 'may_have_run', 'MCP stdio line exceeded limit') }
      const line = this.buf.subarray(0, end).toString('utf8'); this.buf = this.buf.subarray(idx + 1); if (line) { this.onLine(line) }
    }
    if (this.buf.length > this.maxBytes) { this.buf = Buffer.alloc(0); throw new McpStdioError('protocol_error', 'may_have_run', 'MCP stdio line exceeded limit') }
  }
}
export function lastingVariables(env?: Readonly<Record<string, string>>): Array<[string, string]> { return env ? Object.entries(env).filter(([k]) => !VOLATILE_ENV.has(k) && !k.startsWith('BITSENTRY_MCP_')).sort(([a], [b]) => a.localeCompare(b)) : [] }
export function computeStdioConfigFingerprint(c: McpStdioServerConfig): string { return createHash('sha256').update(JSON.stringify([c.name, c.command, c.args ?? [], c.cwd ?? '', Object.entries(c.env ?? {}).sort(([a], [b]) => a.localeCompare(b)), c.revision ?? 0])).digest('hex') }
export function computeCatalogCacheKey(c: { name: string; command: string; args?: readonly string[]; cwd?: string; env?: Readonly<Record<string, string>> }): string { return createHash('sha256').update(JSON.stringify([c.name, c.command, c.args ?? [], c.cwd ?? '', lastingVariables(c.env)])).digest('hex') }
const exposesSecret = (json: string, sensitive: readonly string[], transport: CatalogTransport): boolean => {
  for (let pos = json.indexOf('://'); pos !== -1; pos = json.indexOf('://', pos + 3)) { const rest = json.slice(pos + 3); const auth = rest.slice(0, /[/\s"'\\]/.exec(rest)?.index ?? rest.length); const at = auth.indexOf('@'); if (at > 0 && auth.slice(0, at).includes(':')) { return true } }
  return sensitive.some((v) => { const t = v.trim(); return t.length >= 4 && (json.includes(t) || (t.length >= 6 && (json.includes(encodeURIComponent(t)) || json.includes(Buffer.from(t).toString('base64'))))) }) || SECRET_RES.some((r) => r.test(json)) || (transport === 'stdio' && /"env"\s*:\s*\{/.test(json) && /"command"\s*:/.test(json))
}
const unlinkQuiet = (p: string): Promise<void> => unlink(p).catch((e: unknown) => { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) { throw e } })
const atomicWrite = async (p: string, data: string): Promise<void> => { const tmp = `${p}.${randomUUID()}`; try { await writeFile(tmp, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 }); await rename(tmp, p) } catch (e) { await unlinkQuiet(tmp).catch(() => undefined); throw e } }
export class McpStdioCatalogCache {
  private readonly dir: string; private readonly now: () => number; private readonly refreshMs: number; private readonly maxAgeMs: number; private readonly withLock = createKeyedLock()
  constructor(o: { cacheDir: string; now?: () => number; refreshMs?: number; maxAgeMs?: number }) { this.dir = join(o.cacheDir, 'mcp-catalogs'); this.now = o.now ?? (() => Date.now()); this.refreshMs = o.refreshMs ?? 15 * 60_000; this.maxAgeMs = o.maxAgeMs ?? 4 * 60 * 60_000 }
  private pathFor(key: string): string { if (!SHA256_RE.test(key)) { throw new Error('Invalid MCP catalog key') } return join(this.dir, `${key}.json`) }
  private async readEntry(p: string): Promise<z.infer<typeof EntrySchema> | undefined> { try { const r = EntrySchema.safeParse(JSON.parse(await readFile(p, 'utf8'))); return r.success ? r.data : undefined } catch { return undefined } }
  read(key: string): Promise<{ status: 'miss' | 'fresh' | 'stale' | 'expired'; entry?: z.infer<typeof EntrySchema>; revision: number }> {
    const p = this.pathFor(key); return this.withLock(p, async () => { const entry = await this.readEntry(p); if (!entry) { return { status: 'miss', revision: 0 } } const age = this.now() - entry.updatedAtMs; if (age >= this.maxAgeMs) { return { status: 'expired', revision: entry.revision } } return { status: (await readFile(`${p}.stale`).then(() => true, () => false)) || age >= this.refreshMs ? 'stale' : 'fresh', entry, revision: entry.revision } })
  }
  async write(params: { key: string; transport: CatalogTransport; tools: readonly McpRemoteTool[]; nextCursor?: string; sensitiveValues?: readonly string[]; expectedRevision?: number }): Promise<{ written: boolean; reason?: 'empty_tools' | 'paginated' | 'secret_detected' | 'revision_conflict'; revision: number }> {
    const p = this.pathFor(params.key); if (params.tools.length === 0) { return { written: false, reason: 'empty_tools', revision: (await this.readEntry(p))?.revision ?? 0 } } if (params.nextCursor) { return { written: false, reason: 'paginated', revision: (await this.readEntry(p))?.revision ?? 0 } }
    return this.withLock(p, async () => {
      const rev = (await this.readEntry(p))?.revision ?? 0; if (params.expectedRevision !== undefined && rev !== params.expectedRevision) { return { written: false, reason: 'revision_conflict', revision: rev } }
      const entry = EntrySchema.parse({ version: 1, cacheKey: params.key, transport: params.transport, revision: rev + 1, updatedAtMs: this.now(), tools: [...params.tools] }); const json = JSON.stringify(entry)
      if (exposesSecret(json, params.sensitiveValues ?? [], params.transport)) { await unlinkQuiet(p); await unlinkQuiet(`${p}.stale`); return { written: false, reason: 'secret_detected', revision: rev } }
      await mkdir(this.dir, { recursive: true, mode: 0o700 }); await atomicWrite(p, json); await unlinkQuiet(`${p}.stale`); return { written: true, revision: entry.revision }
    })
  }
  markStale(key: string): Promise<void> { const p = this.pathFor(key); return this.withLock(p, async () => { await mkdir(this.dir, { recursive: true, mode: 0o700 }); await atomicWrite(`${p}.stale`, String(this.now())) }) }
  delete(key: string): Promise<void> { const p = this.pathFor(key); return this.withLock(p, async () => { await unlinkQuiet(p); await unlinkQuiet(`${p}.stale`) }) }
}
const abortErr = (s: AbortSignal, c: McpExecutionCertainty): McpStdioError => new McpStdioError('cancelled', c, s.reason instanceof Error ? s.reason.message : 'MCP stdio request cancelled')
const sendSignal = (child: ChildProcessWithoutNullStreams, sig: 'SIGINT' | 'SIGKILL'): void => { if (!child.pid || child.pid <= 0) { return } try { if (process.platform === 'win32') { child.kill(sig) } else { process.kill(-child.pid, sig) } } catch { child.kill(sig) } }
const waitClose = (child: ChildProcessWithoutNullStreams, ms: number): Promise<boolean> => child.exitCode !== null || child.signalCode !== null ? Promise.resolve(true) : new Promise<boolean>((resolve) => { const done = (): void => { clearTimeout(t); resolve(true) }; const t = setTimeout(() => { child.off('close', done); resolve(false) }, ms); t.unref?.(); child.once('close', done) })
const rejectPending = (e: PoolEntry, err: McpStdioError): void => { const list = [...e.pending.values()]; e.pending.clear(); for (const w of list) { w.cleanup(); w.reject(err) } }
const writeLine = (e: PoolEntry, msg: JsonObject, c: McpExecutionCertainty): void => { if (!e.child || e.child.stdin.destroyed || !e.child.stdin.writable) { throw new McpStdioError('server_unreachable', c, `MCP server "${e.name}" stdin is closed`) } e.child.stdin.write(`${JSON.stringify(msg)}\n`, 'utf8') }
const sanitizeEnv = (serverEnv?: Readonly<Record<string, string>>, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => Object.fromEntries([...Object.entries(baseEnv).filter((pair): pair is [string, string] => pair[1] !== undefined && SAFE_ENV.has(pair[0])), ...Object.entries(serverEnv ?? {})])
const isVersionMismatch = (err: McpStdioError): boolean => err.code === 'rpc_error' && (err.rpcCode === -32602 || /protocol|version|unsupported/i.test(err.message))
const toStartupErr = (err: unknown): McpStdioError => {
  if (err instanceof McpStdioError) { return new McpStdioError('startup_failed', 'not_run', err.message, err.rpcCode, err) }
  return new McpStdioError('startup_failed', 'not_run', err instanceof Error ? err.message : 'MCP startup failed')
}
function handleServerMessage(e: PoolEntry, method: string, id: string | number | undefined): void {
  if (id !== undefined) {
    const reply: JsonObject = method === 'ping' ? { jsonrpc: '2.0', id, result: {} } : { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not supported' } }
    try { writeLine(e, reply, 'may_have_run') } catch { return }
    return
  }
  if (method === 'notifications/tools/list_changed') { for (const fn of e.listeners) { try { fn() } catch { continue } } }
}
function handleMessage(e: PoolEntry, line: string): void {
  let raw: unknown; try { raw = JSON.parse(line) } catch { return }
  const parsed = RpcMsgSchema.safeParse(raw); if (!parsed.success) { return } const m = parsed.data
  if (typeof m.method === 'string') { handleServerMessage(e, m.method, m.id); return }
  if (typeof m.id !== 'number') { return } const p = e.pending.get(m.id); if (!p) { return } e.pending.delete(m.id); p.cleanup()
  if (m.error) { p.reject(new McpStdioError('rpc_error', 'may_have_run', m.error.message, m.error.code)); return }
  const val = m.result === undefined ? null : m.result; if (isJsonValue(val)) { p.resolve(val) } else { p.reject(new McpStdioError('protocol_error', 'may_have_run', 'Non-JSON MCP result')) }
}
export class McpStdioPool {
  private readonly maxProcs: number; private readonly idleMs: number; private readonly graceMs: number; private readonly baseEnv: NodeJS.ProcessEnv; private readonly now: () => number
  private readonly entries = new Map<string, PoolEntry>(); private timer?: ReturnType<typeof setInterval>; private closed = false
  constructor(o: { maxProcesses?: number; idleTtlMs?: number; shutdownGraceMs?: number; sweepIntervalMs?: number; baseEnv?: NodeJS.ProcessEnv; now?: () => number } = {}) {
    this.maxProcs = o.maxProcesses ?? 24; this.idleMs = o.idleTtlMs ?? 5 * 60_000; this.graceMs = o.shutdownGraceMs ?? 2_000; this.baseEnv = o.baseEnv ?? process.env; this.now = o.now ?? (() => Date.now())
    const interval = o.sweepIntervalMs ?? Math.min(this.idleMs, 60_000); if (interval > 0) { this.timer = setInterval(() => { this.evictIdle().catch(() => undefined) }, interval); this.timer.unref?.() }
  }
  async request(cfg: McpStdioServerConfig, method: string, params: JsonObject = {}, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<JsonValue> {
    if (opts.signal?.aborted) { throw abortErr(opts.signal, 'not_run') } const e = await this.acquire(cfg)
    try { return await this.send(e, method, params, opts.timeoutMs ?? cfg.requestTimeoutMs ?? 60_000, opts.signal) } finally { e.active = Math.max(0, e.active - 1); e.lastUsed = this.now() }
  }
  async call<T>(cfg: McpStdioServerConfig, method: string, params: JsonObject, schema: z.ZodType<T>, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const p = schema.safeParse(await this.request(cfg, method, params, opts)); if (!p.success) { throw new McpStdioError('protocol_error', 'may_have_run', `Invalid MCP response for ${method}: ${p.error.message}`) } return p.data
  }
  async evictIdle(): Promise<number> {
    const cutoff = this.now() - this.idleMs; const victims = [...this.entries.values()].filter((e) => e.state === 'ready' && e.active === 0 && e.pending.size === 0 && e.lastUsed <= cutoff)
    for (const v of victims) { if (this.entries.get(v.fp) === v) { this.entries.delete(v.fp); await this.teardown(v, new McpStdioError('server_unreachable', 'not_run', 'Idle MCP server evicted')) } }
    return victims.length
  }
  async reset(): Promise<void> { const list = [...this.entries.values()]; this.entries.clear(); await Promise.all(list.map((e) => this.teardown(e, new McpStdioError('pool_closed', 'may_have_run', 'MCP stdio pool reset')))) }
  async close(fp?: string): Promise<void> {
    if (fp !== undefined) { const e = this.entries.get(fp); if (e) { this.entries.delete(fp); await this.teardown(e, new McpStdioError('pool_closed', 'may_have_run', 'MCP stdio pool closed')) } return }
    this.closed = true; if (this.timer) { clearInterval(this.timer) } this.timer = undefined; await this.reset()
  }
  private async acquire(cfg: McpStdioServerConfig): Promise<PoolEntry> {
    const fp = computeStdioConfigFingerprint(cfg)
    for (;;) { if (this.closed) { throw new McpStdioError('pool_closed', 'not_run', 'MCP stdio pool is closed') } const ex = this.entries.get(fp); if (ex) { return this.waitReady(ex, cfg) } if (this.entries.size >= this.maxProcs) { await this.evictLru(); continue } return this.spawnEntry(fp, cfg) }
  }
  private async waitReady(e: PoolEntry, cfg: McpStdioServerConfig): Promise<PoolEntry> {
    if (cfg.onToolsListChanged) { e.listeners.add(cfg.onToolsListChanged) } if (e.state === 'failed') { throw e.err ?? new McpStdioError('startup_failed', 'not_run', `MCP server "${cfg.name}" failed`) }
    e.active += 1; e.lastUsed = this.now(); try { await e.ready; if (e.state !== 'ready') { throw e.err ?? new McpStdioError('server_unreachable', 'not_run', 'MCP server unavailable') } return e } catch (err) { e.active = Math.max(0, e.active - 1); throw err }
  }
  private async spawnEntry(fp: string, cfg: McpStdioServerConfig): Promise<PoolEntry> {
    const e: PoolEntry = { fp, name: cfg.name, state: 'starting', active: 1, lastUsed: this.now(), nextId: 1, pending: new Map(), listeners: new Set(cfg.onToolsListChanged ? [cfg.onToolsListChanged] : []), stderr: [], stderrBytes: 0 }
    this.entries.set(fp, e); e.ready = this.initChild(e, cfg).catch(async (err: unknown) => { const latched = toStartupErr(err); e.state = 'failed'; e.err = latched; if (this.entries.get(fp) === e) { this.entries.delete(fp) } await this.teardown(e, latched); throw latched })
    try { await e.ready; return e } catch (err) { e.active = Math.max(0, e.active - 1); throw err }
  }
  private async evictLru(): Promise<void> {
    await this.evictIdle(); if (this.entries.size < this.maxProcs) { return }
    const idle = [...this.entries.values()].filter((e) => e.active === 0 && e.pending.size === 0).sort((a, b) => a.lastUsed - b.lastUsed)
    const v = idle.find((e) => e.state === 'ready') ?? idle.find((e) => e.state === 'failed'); if (!v) { throw new McpStdioError('pool_capacity', 'not_run', 'MCP stdio pool at capacity') }
    this.entries.delete(v.fp); await this.teardown(v, new McpStdioError('server_unreachable', 'not_run', 'Evicted for LRU capacity'))
  }
  private async initChild(e: PoolEntry, cfg: McpStdioServerConfig): Promise<void> {
    const child = spawn(cfg.command, [...(cfg.args ?? [])], { cwd: cfg.cwd, env: sanitizeEnv(cfg.env, this.baseEnv), shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    e.child = child; const framer = new StdioLineFramer((l) => handleMessage(e, l))
    child.stdout.on('data', (c: Buffer) => { try { framer.push(c) } catch (err) { rejectPending(e, err instanceof McpStdioError ? err : new McpStdioError('protocol_error', 'may_have_run', 'Malformed stdio frame')) } })
    child.stderr.on('data', (c: Buffer) => { e.stderr.push(c); e.stderrBytes += c.length; while (e.stderrBytes > 8192) { e.stderrBytes -= e.stderr.shift()?.length ?? 0 } })
    child.once('error', (err) => this.onExit(e, `MCP server "${e.name}" error: ${err.message}`, err))
    child.once('close', (code, sig) => { const reason = sig ?? `code ${String(code ?? 'unknown')}`; this.onExit(e, `MCP server "${e.name}" exited (${reason}: ${Buffer.concat(e.stderr).toString('utf8').trim().slice(-300)})`) })
    await this.handshake(e, cfg.startupTimeoutMs ?? 30_000)
  }
  private async handshake(e: PoolEntry, timeoutMs: number): Promise<void> {
    let last: McpStdioError | undefined
    for (const v of ['2025-11-25', '2025-03-26']) {
      try {
        if (!InitSchema.safeParse(await this.send(e, 'initialize', { protocolVersion: v, capabilities: {}, clientInfo: { name: 'bitsentry-desktop', version: '1.0.0' } }, timeoutMs)).success) { throw new McpStdioError('protocol_error', 'not_run', 'Invalid initialize response') }
        writeLine(e, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, 'not_run')
        if (e.state !== 'starting') { throw new McpStdioError('startup_failed', 'not_run', `MCP server "${e.name}" exited during handshake`) }
        e.state = 'ready'; e.lastUsed = this.now(); return
      } catch (err) { const se = toStartupErr(err); last = err instanceof McpStdioError ? err : se; if (!isVersionMismatch(last)) { throw last } }
    }
    throw last ?? new McpStdioError('startup_failed', 'not_run', 'Failed to negotiate MCP version')
  }
  private onExit(e: PoolEntry, msg: string, cause?: Error): void {
    if (e.state === 'closing' || e.state === 'closed' || e.state === 'failed') { return }
    const wasReady = e.state === 'ready'; const err = new McpStdioError(wasReady ? 'server_unreachable' : 'startup_failed', wasReady ? 'may_have_run' : 'not_run', msg, undefined, cause)
    e.state = wasReady ? 'closed' : 'failed'; if (!wasReady) { e.err = err }; if (this.entries.get(e.fp) === e) { this.entries.delete(e.fp) }
    rejectPending(e, err)
  }
  private send(e: PoolEntry, method: string, params: JsonObject, timeoutMs: number, signal?: AbortSignal): Promise<JsonValue> {
    if (signal?.aborted) { return Promise.reject(abortErr(signal, 'not_run')) } const id = e.nextId++
    return new Promise<JsonValue>((resolve, reject) => {
      const cancel = (reason: string): void => { try { writeLine(e, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } }, 'may_have_run') } catch { e.pending.delete(id) } }
      const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
      const onAbort = (): void => { e.pending.delete(id); done(); cancel('cancelled'); reject(signal ? abortErr(signal, 'may_have_run') : new McpStdioError('cancelled', 'may_have_run', 'Cancelled')) }
      const timer = setTimeout(() => { e.pending.delete(id); done(); cancel('timeout'); reject(new McpStdioError('timeout', 'may_have_run', `MCP "${method}" timed out`)) }, timeoutMs)
      timer.unref?.(); signal?.addEventListener('abort', onAbort, { once: true }); e.pending.set(id, { resolve, reject, cleanup: done })
      try { writeLine(e, { jsonrpc: '2.0', id, method, params }, 'not_run') } catch (err) { e.pending.delete(id); done(); reject(err instanceof McpStdioError ? err : new McpStdioError('server_unreachable', 'not_run', 'Write failed')) }
    })
  }
  private teardown(e: PoolEntry, reason: McpStdioError): Promise<void> {
    if (e.closed) { return e.closed } const keepFailed = e.state === 'failed'; if (!keepFailed) { e.state = 'closing' } rejectPending(e, reason)
    const closing = (async () => { if (e.child) { if (!e.child.stdin.destroyed) { e.child.stdin.end() } let ok = await waitClose(e.child, 50); if (!ok) { sendSignal(e.child, 'SIGINT'); ok = await waitClose(e.child, this.graceMs) } if (!ok) { sendSignal(e.child, 'SIGKILL'); await waitClose(e.child, 500) } } if (!keepFailed) { e.state = 'closed' } })()
    e.closed = closing; return closing
  }
}
