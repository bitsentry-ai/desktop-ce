import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DiscoveredAgentMcpServer } from '@bitsentry-ce/components/settings/mcp-servers-client'
import { canonicalMcpToolName, classifyMcpToolRisk, createMcpSearchIndex, describeMcpToolSchema, effectiveMcpToolPolicy, expandMcpEnvironmentReferences, extractMcpToolOutputText, fenceUntrustedTool, formatMcpToolFailure, invokeMcpToolSchema, listAllMcpTools, listMcpServersToolSchema, MCP_ARGUMENT_NAMES_ERROR, mcpArgumentNamesFit, mcpToolAnnotationsSchema, mcpToolCallResultSchema, mcpToolsListResultSchema, normalizeMcpGrantUrl, normalizeMcpToolDescriptors, parseMcpJsonImport, sanitizeMcpArgs, sanitizeMcpUrl, sanitizeMcpVariables, searchMcpTools, searchMcpToolsToolSchema, truncateUtf8Bytes, type DescribeMcpToolInput, type ExternalMcpGatewayPort, type InvokeMcpToolInput, type ListMcpServersInput, type McpAccessLevel, type McpDescribeToolResult, type McpExecutionCertainty, type McpFailureCode, type McpImportDroppedField, type McpImportValueToEnter, type McpInvokeToolContext, type McpRemoteTool, type McpSearchIndex, type McpSearchResult, type McpServerConfig, type McpServerRecord, type McpServerSignInState, type McpServerStatus, type McpServerSummary, type McpServerTransportConfig, type McpServerUpdate, type McpServerVariable, type McpToolDescriptor, type McpToolFailure, type McpToolRiskLevel, type McpTransportType, type SearchMcpToolsInput } from '@bitsentry-ce/core/features/mcp'
import { MCP_STORE_KEY_PREFIX } from '@bitsentry-ce/core/features/connectors'
import { isJsonValue, jsonObjectSchema, type JsonObject, type JsonValue } from '@bitsentry-ce/core/shared/json'
import { wrapUntrustedPromptData } from '@bitsentry-ce/core/shared/untrusted-prompt-data'
import { isRecord } from '@bitsentry-ce/core/shared/values'
import { McpHttpClient, McpHttpError, type McpHttpServerConfig } from './mcp-http-client.js'
import { McpOAuthError, McpOAuthService, McpOAuthStoredRecordSchema, type McpOAuthServerTarget, type McpOAuthStore, type McpOAuthStoredRecord, type McpOAuthTokens } from './mcp-oauth.js'
import { McpStdioCatalogCache, McpStdioError, McpStdioPool, computeCatalogCacheKey, computeStdioConfigFingerprint, lastingVariables, type McpStdioServerConfig } from './mcp-stdio-pool.js'

const MAX_OUT = 32 * 1024
const MAX_WARM_UP_MS = 5_000
const DEFAULT_ACCESS: McpAccessLevel = 'auto-accept-edits'
const PUBLIC_HOST_VARS = new Set(['HOME', 'USER', 'LOGNAME', 'USERNAME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PWD', 'PATH', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'HOSTNAME'])
const KNOWN_FIELDS = new Set(['command', 'args', 'cwd', 'url', 'serverUrl', 'type', 'transport', 'env', 'headers', 'http_headers', 'httpHeaders'])
const HTTP_CODES: Record<McpHttpError['code'], McpFailureCode> = { circuit_open: 'circuit_open', unauthorized: 'auth_required', redirect_blocked: 'redirect_blocked', response_too_large: 'response_too_large', timeout: 'timeout', protocol_error: 'protocol_error', cross_origin_endpoint: 'protocol_error', invalid_destination: 'invalid_arguments', ssrf_blocked: 'invalid_arguments', rpc_error: 'execution_failed', http_error: 'execution_failed', cancelled: 'execution_failed', session_expired: 'server_unreachable', backpressure: 'server_unreachable', network_error: 'server_unreachable' }
type Env = Readonly<Record<string, string | undefined>>
type Agent = DiscoveredAgentMcpServer['sources'][number]['agent']
/** A saved server, and its transport as it runs: secret values are filled in, or empty when none is stored. */
export interface ExternalMcpServer { record: McpServerRecord; transport: McpServerTransportConfig }
export interface McpServerHealth { lastStatus: McpServerStatus; lastError: string | null; lastToolCount: number; lastSyncedAt: string }
/** Stores servers. The records it returns never hold a secret value; only an {@link ExternalMcpServer} does. */
export interface ExternalMcpServerRepository {
  list(): Promise<McpServerRecord[]>
  getById(id: string): Promise<McpServerRecord | null>
  getByName(name: string): Promise<McpServerRecord | null>
  getMaterialized(id: string): Promise<ExternalMcpServer | null>
  listMaterializedEnabled(): Promise<ExternalMcpServer[]>
  create(input: McpServerConfig): Promise<McpServerRecord>
  update(id: string, input: McpServerUpdate): Promise<{ record: McpServerRecord; destinationChanged: boolean; previousUrl: string | null }>
  setEnabled(id: string, enabled: boolean): Promise<McpServerRecord>
  delete(id: string): Promise<boolean>
  updateHealth(id: string, health: McpServerHealth): Promise<McpServerRecord>
}
interface TokenStore { getOAuthToken(k: string): Promise<string | null>; setOAuthToken(k: string, v: string): Promise<void>; deleteOAuthToken(k: string): Promise<void> }
export interface ExternalMcpGatewayDependencies { repository: ExternalMcpServerRepository; oauthTokenStore: TokenStore; cacheDir: string; openExternalUrl?: (url: string) => Promise<void>; env?: Env; fetchImpl?: typeof fetch; now?: () => number; homeDir?: string; pool?: McpStdioPool }
type InvokeResult = { ok: true; output: string; structuredContent?: JsonObject; truncated?: boolean; durationMs: number; certainty: 'may_have_run' } | McpToolFailure
interface Runtime { cacheKey: string; transport: McpTransportType; stdio?: McpStdioServerConfig; http?: McpHttpServerConfig; oauthTarget?: McpOAuthServerTarget; secrets: string[]; missing: string[] }
interface Catalog { key: string; json: string; tools: McpRemoteTool[]; described: Map<McpAccessLevel, McpToolDescriptor[]> }

const notRun = (code: McpFailureCode, message: string): McpToolFailure => formatMcpToolFailure({ code, certainty: 'not_run', message })
const missingSecrets = (names: readonly string[]): string => `Missing required secret values: ${names.join(', ')}`
const addSec = (s: Set<string>, v?: string): void => { const t = v?.trim(); if (t && t.length >= 4) { s.add(t) } }
const parseJsonSafe = (raw: string, reviver?: (key: string, value: JsonValue) => JsonValue): JsonValue | undefined => { try { const parsed: unknown = JSON.parse(raw, reviver); return isJsonValue(parsed) ? parsed : undefined } catch { return undefined } }
const grantKey = (name: string, url: string): string => { const digest = createHash('sha256').update(`${name.trim()}\0${normalizeMcpGrantUrl(url)}`).digest('hex'); return `${MCP_STORE_KEY_PREFIX}oauth:${digest.slice(0, 32)}` }
const redact = (text: string, secrets: readonly string[]): string => { let out = text; for (const s of [...new Set(secrets.filter((v) => v.trim().length >= 4))].sort((a, b) => b.length - a.length)) { for (const v of s.length >= 6 ? [s, encodeURIComponent(s), Buffer.from(s).toString('base64')] : [s]) { if (out.includes(v)) { out = out.split(v).join('[REDACTED]') } } } return out }
function expandVars(variables: readonly McpServerVariable[], hostEnv: Env, secrets: Set<string>, missing: Set<string>): Record<string, string> {
  const out = new Map<string, string>()
  for (const { name, value, sensitive } of variables) {
    if (sensitive && !value.trim()) { missing.add(name); continue }
    const expanded = expandMcpEnvironmentReferences(value, hostEnv)
    if (sensitive) { addSec(secrets, value); addSec(secrets, expanded.value) }
    for (const unset of expanded.missing) missing.add(unset)
    if (expanded.missing.length === 0) out.set(name, expanded.value)
  }
  return Object.fromEntries(out)
}
function mapStdioCode(c: McpStdioError['code']): McpFailureCode { if (c === 'timeout') { return 'timeout' } if (c === 'protocol_error') { return 'protocol_error' } return c === 'rpc_error' || c === 'cancelled' ? 'execution_failed' : 'server_unreachable' }
const mapErr = (err: unknown, secrets: readonly string[], fallback: McpExecutionCertainty): McpToolFailure => {
  const msg = (m: string): string => redact(m, secrets) || 'MCP tool execution failed.'
  if (err instanceof McpStdioError) { return formatMcpToolFailure({ code: mapStdioCode(err.code), certainty: err.certainty, message: msg(err.message) }) }
  if (err instanceof McpHttpError) { return formatMcpToolFailure({ code: HTTP_CODES[err.code], certainty: err.certainty, message: msg(err.message), ...(err.code === 'unauthorized' ? { remediation: 'Sign in to this MCP server and retry.' } : {}) }) }
  if (err instanceof McpOAuthError) { return formatMcpToolFailure({ code: 'auth_required', certainty: 'not_run', message: msg(err.message), remediation: 'Reconnect OAuth and retry.' }) }
  return formatMcpToolFailure({ code: 'execution_failed', certainty: fallback, message: msg(err instanceof Error ? err.message : 'MCP tool execution failed.') })
}
const describeTools = (rec: McpServerRecord, tools: readonly McpRemoteTool[], access: McpAccessLevel): McpToolDescriptor[] =>
  normalizeMcpToolDescriptors(tools, { serverId: rec.id, serverName: rec.name, trustReadOnlyHints: rec.trustReadOnlyHints, nameOf: canonicalMcpToolName, policyOf: (name, risk) => effectiveMcpToolPolicy(risk, name, rec.toolPolicy, access) })
const fence = <T extends { title?: string; description: string; inputSchema?: JsonObject }>(tool: T): T => fenceUntrustedTool(tool, wrapUntrustedPromptData)
const riskOf = (rec: McpServerRecord, tool: McpRemoteTool): McpToolRiskLevel => classifyMcpToolRisk(mcpToolAnnotationsSchema.safeParse(tool.annotations).data, rec.trustReadOnlyHints)
const toValueMap = (vs: readonly McpServerVariable[]): DiscoveredAgentMcpServer['env'] => Object.fromEntries(vs.map((v) => [v.name, { value: v.value, sensitive: v.sensitive }]))
function stripComment(line: string): string {
  let q = ''
  for (let i = 0; i < line.length; i += 1) { const ch = line[i] ?? ''; if (q) { if (ch === q && line[i - 1] !== '\\') { q = '' } } else if (ch === '"' || ch === "'") { q = ch } else if (ch === '#') { return line.slice(0, i) } }
  return line
}
function parseTomlValue(vr: string): JsonValue | undefined {
  if (vr === 'true' || vr === 'false') { return vr === 'true' }
  if (vr.startsWith('[')) { const p = parseJsonSafe(vr); return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : undefined }
  return vr.replace(/^["']|["']$/g, '')
}
function applyTomlLine(map: Map<string, JsonObject>, cur: string[], line: string): string[] {
  if (line.startsWith('[') && line.endsWith(']')) { const next = line.slice(1, -1).split('.').map((s) => s.trim().replace(/^["']|["']$/g, '')); if (next[0] === 'mcp_servers' && next[1] && !map.has(next[1])) { map.set(next[1], {}) } return next }
  const eq = line.indexOf('='); if (cur[0] !== 'mcp_servers' || !cur[1] || eq === -1) { return cur }
  const val = parseTomlValue(line.slice(eq + 1).trim()); if (val === undefined) { return cur }
  const k = line.slice(0, eq).trim().replace(/^["']|["']$/g, ''); const rec = map.get(cur[1]) ?? {}; map.set(cur[1], rec)
  if (cur[2]) { const prev = rec[cur[2]]; const sub: JsonObject = isRecord(prev) ? { ...prev } : {}; sub[k] = val; rec[cur[2]] = sub } else { rec[k] = val } return cur
}
function parseCodexToml(text: string): Array<[string, JsonObject]> {
  const map = new Map<string, JsonObject>(); let cur: string[] = []
  for (const rawLine of text.split(/\r?\n/)) { const line = stripComment(rawLine).trim(); if (line) { cur = applyTomlLine(map, cur, line) } }
  return [...map.entries()]
}
function inferTransport(obj: JsonObject, cmd?: string, rawUrl?: string): McpTransportType | null {
  const t = typeof obj.type === 'string' ? obj.type : obj.transport; if (t === 'sse' || t === 'stdio') { return t }
  if (t === 'http' || t === 'streamable-http' || t === 'streamableHttp' || rawUrl) { return 'http' } return cmd ? 'stdio' : null
}
function buildDiscovered(agent: Agent, path: string, name: string, obj: JsonObject): DiscoveredAgentMcpServer | null {
  const cmd = typeof obj.command === 'string' && obj.command ? obj.command : undefined; let rawUrl: string | undefined; if (typeof obj.url === 'string') { rawUrl = obj.url } else if (typeof obj.serverUrl === 'string') { rawUrl = obj.serverUrl }
  const transport = inferTransport(obj, cmd, rawUrl); if (!transport) { return null } const needed: McpImportValueToEnter[] = []; const dropped: McpImportDroppedField[] = []; const env = toValueMap(sanitizeMcpVariables(name, 'env', obj.env, needed, dropped)); const headers = toValueMap(sanitizeMcpVariables(name, 'header', obj.headers ?? obj.http_headers ?? obj.httpHeaders, needed, dropped))
  const args = obj.args === undefined ? undefined : sanitizeMcpArgs(name, obj.args, needed, dropped); const url = rawUrl ? sanitizeMcpUrl(name, rawUrl, needed) : undefined; const cwd = typeof obj.cwd === 'string' && obj.cwd ? obj.cwd : undefined
  return { fingerprint: createHash('sha256').update(JSON.stringify([transport, cmd ?? '', args ?? [], cwd ?? '', url ?? '', Object.keys(env).sort(), Object.keys(headers).sort()])).digest('hex'), name, transport, command: cmd, args, cwd, url, env, headers, valuesToEnter: needed.map((n) => ({ kind: n.target, key: n.name })), dropped: [...Object.keys(obj).filter((k) => !KNOWN_FIELDS.has(k)), ...dropped.map((d) => d.key)].sort(), sources: [{ agent, filePath: path, serverName: name }] }
}
async function readAgentEntries(path: string, toml?: boolean): Promise<Array<[string, JsonObject]>> {
  const raw = await readFile(path, 'utf8').catch(() => null); if (!raw) { return [] }
  if (toml) { return parseCodexToml(raw) } const root = parseJsonSafe(raw)
  return isRecord(root) && isRecord(root.mcpServers) ? Object.entries(root.mcpServers).filter((e): e is [string, JsonObject] => isRecord(e[1])) : []
}
async function scanAgents(home: string, env: Readonly<Record<string, string | undefined>>): Promise<DiscoveredAgentMcpServer[]> {
  const codex = env.CODEX_HOME?.trim() || join(home, '.codex'); const byFp = new Map<string, DiscoveredAgentMcpServer>()
  const targets: Array<{ agent: Agent; path: string; toml?: boolean }> = [{ agent: 'claude', path: join(home, '.claude.json') }, { agent: 'codex', path: join(codex, 'config.toml'), toml: true }, { agent: 'cursor', path: join(home, '.cursor', 'mcp.json') }, { agent: 'antigravity', path: join(home, '.gemini', 'antigravity', 'mcp_config.json') }, { agent: 'kiro', path: join(home, '.kiro', 'settings', 'mcp.json') }]
  for (const t of targets) { for (const [name, obj] of await readAgentEntries(t.path, t.toml)) { const d = buildDiscovered(t.agent, t.path, name, obj); if (!d) { continue } const ex = byFp.get(d.fingerprint); if (ex) { ex.sources.push(...d.sources) } else { byFp.set(d.fingerprint, d) } } }
  return [...byFp.values()]
}
const oauthAdapter = (s: TokenStore): McpOAuthStore => ({ load: async (k) => { const r = await s.getOAuthToken(k); if (!r) { return null } const p = McpOAuthStoredRecordSchema.safeParse(parseJsonSafe(r)); return p.success ? p.data : null }, save: (k, r: McpOAuthStoredRecord) => s.setOAuthToken(k, JSON.stringify(r)), delete: (k) => s.deleteOAuthToken(k) })
function needsSecrets({ name, transport }: McpServerConfig, missing: readonly McpImportValueToEnter[]): boolean {
  const variables = transport.type === 'stdio' ? transport.env : [...transport.headers, ...(transport.oauth?.clientSecret ? [transport.oauth.clientSecret] : [])]
  return missing.some((m) => m.server === name) || variables.some((v) => v.sensitive && !v.value.trim())
}
const safeStructured = (sc: JsonObject | undefined, secrets: readonly string[]): JsonObject | undefined => sc && jsonObjectSchema.safeParse(parseJsonSafe(redact(JSON.stringify(sc), secrets), (_key, value) => typeof value === 'string' ? wrapUntrustedPromptData(value) : value)).data
function probeStatusFor(code: McpFailureCode): McpServerStatus { if (code === 'auth_required') { return 'auth_required' } return code === 'server_unreachable' || code === 'timeout' || code === 'circuit_open' ? 'disconnected' : 'error' }

export class ExternalMcpGatewayService implements ExternalMcpGatewayPort {
  private readonly repo: ExternalMcpServerRepository; private readonly tokens: TokenStore; private readonly openUrl?: (url: string) => Promise<void>; private readonly env: Env; private readonly now: () => number; private readonly homeDir?: string
  private readonly pool: McpStdioPool; private readonly http: McpHttpClient; private readonly oauth: McpOAuthService; private readonly cache: McpStdioCatalogCache
  private readonly catalogs = new Map<string, Catalog>(); private readonly cacheKeys = new Map<string, string>(); private readonly stdioFps = new Map<string, Set<string>>(); private readonly httpCfgs = new Map<string, Map<string, McpHttpServerConfig>>(); private readonly flows = new Map<string, { flowId: string; cancel: () => Promise<void> }>()
  private readonly bg = new Map<string, Promise<void>>(); private readonly warmUps = new Map<string, Promise<void>>(); private readonly inflightRefresh = new Map<string, Promise<McpRemoteTool[]>>(); private readonly indexes = new Map<McpAccessLevel, McpSearchIndex>(); private destroyed = false
  constructor(d: ExternalMcpGatewayDependencies) {
    this.repo = d.repository; this.tokens = d.oauthTokenStore; this.openUrl = d.openExternalUrl; this.env = d.env ?? process.env; this.now = d.now ?? (() => Date.now()); this.homeDir = d.homeDir
    this.pool = d.pool ?? new McpStdioPool({ baseEnv: this.env, now: this.now }); this.http = new McpHttpClient({ fetchImpl: d.fetchImpl, now: this.now }); this.oauth = new McpOAuthService({ store: oauthAdapter(d.oauthTokenStore), fetchImpl: d.fetchImpl, now: this.now }); this.cache = new McpStdioCatalogCache({ cacheDir: d.cacheDir, now: this.now })
  }
  async listServers(input?: ListMcpServersInput): Promise<McpServerSummary[]> {
    const { includeDisabled } = listMcpServersToolSchema.parse(input ?? {})
    return Promise.all((await this.repo.list()).filter((r) => includeDisabled || r.enabled).map((r) => this.summary(r)))
  }
  async listServerTools(id: string): Promise<McpToolDescriptor[]> {
    const { server, rt } = await this.loadById(id)
    return describeTools(server.record, await this.loadTools(server, rt), DEFAULT_ACCESS)
  }
  async searchTools(input: SearchMcpToolsInput, o?: { accessLevel?: McpAccessLevel }): Promise<McpSearchResult> {
    const request = searchMcpToolsToolSchema.parse(input); const access = o?.accessLevel ?? DEFAULT_ACCESS; const enabled = await this.repo.listMaterializedEnabled()
    await Promise.all(enabled.map((server) => this.warmUp(server)))
    let index = this.indexes.get(access)
    if (!index) { index = createMcpSearchIndex(enabled.flatMap(({ record }) => this.searchable(record, access))); this.indexes.set(access, index) }
    const found = searchMcpTools(index, request)
    return { ...found, items: found.items.map(fence) }
  }
  async describeTool(input: DescribeMcpToolInput, o?: { accessLevel?: McpAccessLevel }): Promise<McpDescribeToolResult> {
    const found = await this.findTool(describeMcpToolSchema.safeParse(input))
    if ('ok' in found) return found
    const [tool] = describeTools(found.server.record, [found.tool], o?.accessLevel ?? DEFAULT_ACCESS)
    return { ok: true, tool: fence(tool) }
  }
  async invokeTool(input: InvokeMcpToolInput, ctx?: McpInvokeToolContext): Promise<InvokeResult> {
    const p = invokeMcpToolSchema.safeParse(input); const found = await this.findTool(p, ctx)
    if ('ok' in found) return found
    const args = p.data?.arguments ?? {}; const refused = this.checkPolicy(found.server.record, found.tool, ctx)
    if (refused?.code === 'approval_required' && !mcpArgumentNamesFit(found.tool.inputSchema, args)) return notRun('invalid_arguments', MCP_ARGUMENT_NAMES_ERROR)
    return refused ?? this.execute(found, args, ctx)
  }
  async probeServer(id: string): Promise<{ ok: boolean; status: McpServerStatus; toolCount: number; durationMs: number; error?: string }> {
    const t0 = this.now(); const server = await this.reqMat(id); const rt = await this.resolve(server); const toolCount = server.record.lastToolCount
    const fail = async (status: McpServerStatus, error: string) => { await this.health(id, status, error, toolCount); return { ok: false, status, toolCount, durationMs: Math.max(0, this.now() - t0), error } }
    if (rt.missing.length > 0) return fail('auth_required', missingSecrets(rt.missing))
    try {
      const reach = rt.http && await this.http.probeReachability(rt.http, { timeoutMs: Math.min(server.record.timeoutMs, 15_000) })
      if (reach && !reach.reachable && reach.redirectBlocked) return await fail('error', redact(reach.error ?? 'Redirect blocked.', rt.secrets))
      return { ok: true, status: 'connected', toolCount: (await this.refreshCache(server, rt)).length, durationMs: Math.max(0, this.now() - t0) }
    } catch (e) { const failure = mapErr(e, rt.secrets, 'not_run'); return fail(probeStatusFor(failure.code), failure.message) }
  }
  async refreshServerTools(id: string): Promise<McpToolDescriptor[]> {
    const { server, rt } = await this.loadById(id)
    try { return describeTools(server.record, await this.refreshCache(server, rt), DEFAULT_ACCESS) } catch (e) { const f = mapErr(e, rt.secrets, 'not_run'); await this.health(id, f.code === 'auth_required' ? 'auth_required' : 'error', f.message, server.record.lastToolCount); throw new Error(f.message, { cause: e }) }
  }
  async importJson(rawJson: string, enable: boolean): Promise<{ imported: McpServerRecord[]; skipped: Array<{ name: string; reason: string }>; valuesToEnter: McpImportValueToEnter[]; dropped: McpImportDroppedField[] }> {
    const { servers, rejected: skipped, valuesToEnter, dropped } = parseMcpJsonImport(rawJson); const imported: McpServerRecord[] = []
    for (const server of servers) {
      if (await this.repo.getByName(server.name)) skipped.push({ name: server.name, reason: 'An MCP server with this name already exists.' })
      else imported.push(await this.repo.create({ ...server, enabled: enable && !needsSecrets(server, valuesToEnter) }))
    }
    this.indexes.clear(); return { imported, skipped, valuesToEnter, dropped }
  }
  discoverAgentServers(): Promise<DiscoveredAgentMcpServer[]> { return scanAgents(this.homeDir ?? homedir(), this.env) }
  async startOAuth(id: string, o: { mode?: 'loopback' | 'paste-back'; scopes?: readonly string[]; openBrowser?: boolean } = {}): Promise<{ flowId: string; authorizationUrl: string; redirectUri: string; mode: 'loopback' | 'paste-back'; waitForCallback?: () => Promise<McpOAuthTokens>; cancel: () => Promise<void> }> {
    const server = await this.reqMat(id); const mode = o.mode ?? 'loopback'; await this.flows.get(id)?.cancel(); const s = await this.oauth.startSignIn(this.oauthTarget(server), { mode, scopes: o.scopes }); const end = (): void => { if (this.flows.get(id)?.flowId === s.flowId) { this.flows.delete(id) } }; const cancel = async (): Promise<void> => { end(); await s.cancel() }
    const raced = this.flows.get(id); this.flows.set(id, { flowId: s.flowId, cancel }); await raced?.cancel(); if (o.openBrowser !== false && this.openUrl) { await this.openUrl(s.authorizationUrl) } const wait = s.waitForCallback
    return { flowId: s.flowId, authorizationUrl: s.authorizationUrl, redirectUri: s.redirectUri, mode, ...(wait ? { waitForCallback: async () => { try { const t = await wait(); end(); this.closeHttp(id); await this.health(id, 'idle', null, server.record.lastToolCount); return t } catch (e) { end(); throw e } } } : {}), cancel }
  }
  async completeOAuth(id: string, callbackUrl: string): Promise<McpOAuthTokens> { const server = await this.reqMat(id); const flowId = this.flows.get(id)?.flowId; if (!flowId) { throw new Error(`No active OAuth flow for "${server.record.name}".`) } try { const t = await this.oauth.completeSignIn(flowId, callbackUrl); this.flows.delete(id); this.closeHttp(id); await this.health(id, 'idle', null, server.record.lastToolCount); return t } catch (e) { if (!this.oauth.hasFlow(flowId)) { this.flows.delete(id) } throw e } }
  async signOutOAuth(id: string): Promise<void> { const server = await this.reqMat(id); this.flows.delete(id); await this.oauth.signOut(this.oauthTarget(server).serverKey); this.closeHttp(id); this.indexes.clear(); await this.health(id, 'auth_required', null, server.record.lastToolCount) }
  /** Deletes the grant of an endpoint this server no longer uses and stops its refresh timer. */
  signOutOAuthGrant(serverName: string, serverUrl: string): Promise<void> { return this.oauth.signOut(grantKey(serverName, serverUrl)) }
  async notifyServerChanged(id: string, previousUrl?: string | null): Promise<void> {
    const fps = this.stdioFps.get(id); this.stdioFps.delete(id); if (fps) { await Promise.all([...fps].map((f) => this.pool.close(f))) }
    this.closeHttp(id); const oldKey = this.cacheKeys.get(id); this.cacheKeys.delete(id); if (oldKey) { await this.cache.delete(oldKey) }
    const current = await this.repo.getMaterialized(id)
    if (current) { const rt = await this.resolve(current); if (rt.cacheKey !== oldKey) { await this.cache.delete(rt.cacheKey) } if (previousUrl) { this.http.close({ name: current.record.name, url: previousUrl, transport: current.record.transport.type === 'sse' ? 'sse' : 'streamable-http' }) } }
    this.dropCatalog(id); await this.flows.get(id)?.cancel()
  }
  async reset(): Promise<void> { await this.pool.reset(); this.http.close(); await this.oauth.reset(); await Promise.allSettled([...this.bg.values()]); for (const map of [this.bg, this.warmUps, this.inflightRefresh, this.catalogs, this.cacheKeys, this.stdioFps, this.httpCfgs, this.flows, this.indexes]) { map.clear() } }
  async destroy(): Promise<void> { this.destroyed = true; await this.pool.close(); this.http.close(); await this.oauth.dispose(); await this.reset() }
  private dropCatalog(id: string): void { this.catalogs.delete(id); this.indexes.clear() }
  private setCatalog(id: string, key: string, tools: McpRemoteTool[]): void { const json = JSON.stringify(tools); const prev = this.catalogs.get(id); if (prev?.key === key && prev.json === json) { return } this.catalogs.set(id, { key, json, tools, described: new Map() }); this.indexes.clear() }
  /** The tools of one server that a search may show. They stay the same objects, so that the index can reuse its work. */
  private searchable(record: McpServerRecord, access: McpAccessLevel): McpToolDescriptor[] {
    const catalog = this.catalogs.get(record.id); let tools = catalog?.described.get(access)
    if (catalog && !tools) { tools = describeTools(record, catalog.tools, access).filter((t) => t.policyMode !== 'deny'); catalog.described.set(access, tools) }
    return tools ?? []
  }
  private async reqMat(id: string): Promise<ExternalMcpServer> { const server = await this.repo.getMaterialized(id); if (!server) { throw new Error(`MCP server not found: ${id}`) } return server }
  private async loadById(id: string): Promise<{ server: ExternalMcpServer; rt: Runtime }> { const server = await this.reqMat(id); const rt = await this.resolve(server); if (rt.missing.length > 0) { throw new Error(missingSecrets(rt.missing)) } return { server, rt } }
  /** Reads the tools of a server that has none in memory. A slow server holds up the search once, and then goes on in the background. */
  private warmUp(server: ExternalMcpServer): Promise<void> {
    const { id, timeoutMs } = server.record; const running = this.catalogs.has(id) ? Promise.resolve() : this.warmUps.get(id)
    if (running) return running
    const wait = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(timeoutMs, MAX_WARM_UP_MS)); timer.unref?.()
      this.readForSearch(server).catch(() => undefined).finally(() => { clearTimeout(timer); if (this.warmUps.get(id) === wait) { this.warmUps.delete(id) } resolve() })
    })
    this.warmUps.set(id, wait); return wait
  }
  private async readForSearch(server: ExternalMcpServer): Promise<void> {
    try { const rt = await this.resolve(server); if (rt.missing.length === 0) { await this.loadTools(server, rt) } } catch (e) { if (e instanceof McpOAuthError || (e instanceof McpHttpError && e.code === 'unauthorized')) { await this.health(server.record.id, 'auth_required', 'Authentication required.', server.record.lastToolCount) } }
  }
  private oauthTarget({ record: { name }, transport }: ExternalMcpServer): McpOAuthServerTarget {
    if (transport.type === 'stdio') { throw new Error(`MCP server "${name}" does not support OAuth on stdio.`) } const { url, oauth } = transport
    return { serverKey: grantKey(name, url), serverUrl: url, ...(oauth ? { oauth: { ...oauth, clientSecret: oauth.clientSecret?.value || undefined } } : {}) }
  }
  private closeHttp(id: string): void { const map = this.httpCfgs.get(id); this.httpCfgs.delete(id); for (const c of map?.values() ?? []) { this.http.close(c) } }
  private async findTool(input: { data?: DescribeMcpToolInput; error?: Error }, ctx?: McpInvokeToolContext): Promise<{ server: ExternalMcpServer; rt: Runtime; tool: McpRemoteTool } | McpToolFailure> {
    const { data } = input; if (!data) { return notRun('invalid_arguments', input.error?.message ?? 'Invalid arguments.') } if (this.destroyed) { return notRun('server_unreachable', 'MCP gateway has been destroyed.') }
    const { serverName, toolName } = data; const rec = await this.repo.getByName(serverName); if (rec && !rec.enabled) { return notRun('server_disabled', `MCP server "${rec.name}" is disabled.`) }
    const server = rec && await this.repo.getMaterialized(rec.id); if (!server) { return notRun('tool_not_found', `MCP server "${serverName}" was not found.`) }
    const rt = await this.resolve(server); if (rt.missing.length > 0) { return notRun('auth_required', missingSecrets(rt.missing)) } const { id, name, revision } = server.record
    if (ctx?.approved === true && (ctx.expectedServerId !== id || ctx.expectedRevision !== revision)) { return notRun('approval_required', `MCP server "${name}" changed after this call was approved. Nothing ran. Call the tool again to ask for a new approval.`) }
    try { const tool = (await this.loadTools(server, rt)).find((t) => t.name === toolName); return tool ? { server, rt, tool } : notRun('tool_not_found', `Tool "${toolName}" was not found.`) } catch (e) { return mapErr(e, rt.secrets, 'not_run') }
  }
  private async addOAuthSecrets(target: McpOAuthServerTarget, secrets: Set<string>): Promise<void> { const raw = await this.tokens.getOAuthToken(target.serverKey).catch(() => null); if (!raw) { return } const p = McpOAuthStoredRecordSchema.safeParse(parseJsonSafe(raw)); if (p.success) { addSec(secrets, p.data.tokens?.accessToken); addSec(secrets, p.data.tokens?.refreshToken) } }
  private async resolve(server: ExternalMcpServer): Promise<Runtime> {
    const { record: { id, name, revision, timeoutMs }, transport } = server; const secrets = new Set<string>(); const missing = new Set<string>()
    if (transport.type === 'stdio') {
      const { command, cwd } = transport; const env = expandVars(transport.env, this.env, secrets, missing); const argEnv = { ...this.env, ...env }
      const args = transport.args.map((arg) => { const exp = expandMcpEnvironmentReferences(arg, argEnv); for (const unset of exp.missing) { missing.add(unset) } for (const used of exp.resolvedNames) { if (!Object.hasOwn(env, used) && !PUBLIC_HOST_VARS.has(used.toUpperCase())) { addSec(secrets, this.env[used]) } } return exp.value })
      const cacheKey = computeCatalogCacheKey({ name, command, args: transport.args, cwd, env })
      const stdio: McpStdioServerConfig = { name, command, args, ...(cwd ? { cwd } : {}), env, revision, requestTimeoutMs: timeoutMs, onToolsListChanged: () => { if (!this.destroyed) { this.dropCatalog(id); this.cache.markStale(cacheKey).catch(() => undefined) } } }
      this.cacheKeys.set(id, cacheKey); const set = this.stdioFps.get(id) ?? new Set<string>(); set.add(computeStdioConfigFingerprint(stdio)); this.stdioFps.set(id, set); return { cacheKey, transport: 'stdio', stdio, secrets: [...secrets], missing: [...missing] }
    }
    const { type, url } = transport; const headers = expandVars(transport.headers, this.env, secrets, missing); const cacheKey = createHash('sha256').update(JSON.stringify([name, type, url, lastingVariables(headers)])).digest('hex')
    const target = this.oauthTarget(server); addSec(secrets, target.oauth?.clientSecret); await this.addOAuthSecrets(target, secrets)
    const http: McpHttpServerConfig = { name, url, transport: type === 'sse' ? 'sse' : 'streamable-http', headers, requestTimeoutMs: timeoutMs, getAuthorizationHeader: () => this.oauth.getAuthorizationHeader(target), refreshAuthorization: (h) => this.oauth.handleUnauthorized(target, h) }
    this.cacheKeys.set(id, cacheKey); const map = this.httpCfgs.get(id) ?? new Map<string, McpHttpServerConfig>(); map.set(`${http.transport}|${name}|${url}`, http); this.httpCfgs.set(id, map); return { cacheKey, transport: type, http, oauthTarget: target, secrets: [...secrets], missing: [...missing] }
  }
  private async loadTools(server: ExternalMcpServer, rt: Runtime): Promise<McpRemoteTool[]> {
    const { id } = server.record; const mem = this.catalogs.get(id); if (mem?.key === rt.cacheKey) { return mem.tools } const disk = await this.cache.read(rt.cacheKey); if (!disk.entry) { return this.refreshCache(server, rt) }
    this.setCatalog(id, rt.cacheKey, disk.entry.tools); if (disk.status === 'stale' && !this.destroyed && !this.bg.has(id)) { const task = this.refreshCache(server, rt, disk.revision).then(() => undefined, () => undefined).finally(() => { this.bg.delete(id) }); this.bg.set(id, task) } return disk.entry.tools
  }
  private fetchAllTools(server: ExternalMcpServer, { stdio, http }: Runtime): Promise<{ tools: McpRemoteTool[]; nextCursor?: string }> {
    const opts = { timeoutMs: server.record.timeoutMs }
    return listAllMcpTools(async (params) => {
      if (stdio) { return this.pool.call(stdio, 'tools/list', params, mcpToolsListResultSchema, opts) }
      return http ? this.http.call(http, 'tools/list', params, mcpToolsListResultSchema, { readOnly: true, ...opts }) : { tools: [] }
    }, { maxPages: 50 })
  }
  private refreshCache(server: ExternalMcpServer, rt: Runtime, expectedRevision?: number): Promise<McpRemoteTool[]> {
    const sfKey = `${server.record.id}:${rt.cacheKey}`; const inflight = this.inflightRefresh.get(sfKey); if (inflight) { return inflight }
    const run = (async (): Promise<McpRemoteTool[]> => {
      const { tools, nextCursor } = await this.fetchAllTools(server, rt); if (this.destroyed) { return tools }
      const res = await this.cache.write({ key: rt.cacheKey, transport: rt.transport, tools, nextCursor, sensitiveValues: rt.secrets, expectedRevision })
      if (res.reason !== 'revision_conflict') { this.setCatalog(server.record.id, rt.cacheKey, tools); await this.health(server.record.id, 'connected', null, tools.length) } return tools
    })().finally(() => { if (this.inflightRefresh.get(sfKey) === run) { this.inflightRefresh.delete(sfKey) } })
    this.inflightRefresh.set(sfKey, run); return run
  }
  private checkPolicy(rec: McpServerRecord, tool: McpRemoteTool, ctx?: McpInvokeToolContext): McpToolFailure | null {
    const riskLevel = riskOf(rec, tool); const mode = effectiveMcpToolPolicy(riskLevel, tool.name, rec.toolPolicy, ctx?.accessLevel ?? DEFAULT_ACCESS)
    if (mode === 'deny') { return notRun('policy_denied', `Tool "${tool.name}" on "${rec.name}" is denied by policy.`) }
    if (ctx?.toolProfile === 'runbook_step' && riskLevel !== 'read') { return notRun('policy_denied', `Tool "${tool.name}" is blocked in runbook steps because only read-only tools are allowed.`) }
    if (mode !== 'approve' || ctx?.approved === true) { return null } return { ...notRun('approval_required', `Tool "${tool.name}" requires approval.`), riskLevel, serverId: rec.id, configRevision: rec.revision }
  }
  private async execute({ server, rt, tool }: { server: ExternalMcpServer; rt: Runtime; tool: McpRemoteTool }, args: JsonObject, ctx?: McpInvokeToolContext): Promise<InvokeResult> {
    const t0 = this.now(); const readOnly = riskOf(server.record, tool) === 'read'
    try {
      const reqOpts = { timeoutMs: server.record.timeoutMs, signal: ctx?.signal }; let raw: JsonValue | undefined
      if (rt.stdio) { raw = await this.pool.request(rt.stdio, 'tools/call', { name: tool.name, arguments: args }, reqOpts) } else if (rt.http) { raw = await this.http.request(rt.http, 'tools/call', { name: tool.name, arguments: args }, { readOnly, ...reqOpts }) }
      const p = mcpToolCallResultSchema.safeParse(raw); if (!p.success) { return formatMcpToolFailure({ code: 'protocol_error', certainty: 'may_have_run', message: `Invalid MCP tools/call response: ${p.error.message}` }) } if (p.data.isError === true) { return formatMcpToolFailure({ code: 'execution_failed', certainty: 'may_have_run', message: 'MCP tool returned an error result.' }) }
      const oauthTok = rt.oauthTarget ? await this.oauth.getAccessToken(rt.oauthTarget).catch(() => undefined) : undefined; const secrets = oauthTok ? [...new Set([...rt.secrets, oauthTok])] : rt.secrets
      const structuredContent = safeStructured(p.data.structuredContent, secrets); const { text: kept, truncated } = truncateUtf8Bytes(redact(extractMcpToolOutputText(p.data), secrets), MAX_OUT); const text = truncated ? `${kept}\n...[truncated]` : kept
      return { ok: true, output: wrapUntrustedPromptData(text), ...(structuredContent ? { structuredContent } : {}), ...(truncated ? { truncated: true } : {}), durationMs: Math.max(0, this.now() - t0), certainty: 'may_have_run' }
    } catch (e) { return mapErr(e, rt.secrets, 'may_have_run') }
  }
  private async readSignIn({ name, transport }: McpServerRecord): Promise<McpServerSignInState> {
    if (transport.type === 'stdio') { return 'no-sign-in' }
    const raw = await this.tokens.getOAuthToken(grantKey(name, transport.url)).catch(() => null)
    if (raw && McpOAuthStoredRecordSchema.safeParse(parseJsonSafe(raw)).data?.tokens) { return 'signed-in' }
    return transport.oauth ? 'signed-out' : 'no-sign-in'
  }
  private unavailableReason(rec: McpServerRecord, signIn: McpServerSignInState, missing: readonly string[]): string | undefined {
    if (!rec.enabled) { return 'Server is disabled.' } if (signIn === 'signed-out') { return 'OAuth sign-in required.' } return missing.length > 0 ? missingSecrets(missing) : undefined
  }
  private async summary(rec: McpServerRecord): Promise<McpServerSummary> {
    const { id, name, enabled, eager, transport, lastStatus, lastError, lastSyncedAt } = rec; const signIn = await this.readSignIn(rec); const server = await this.repo.getMaterialized(id)
    const { missing, secrets } = server ? await this.resolve(server) : { missing: [], secrets: [] }; const unavailableReason = this.unavailableReason(rec, signIn, missing)
    return {
      id, name, enabled, eager, transportType: transport.type, signIn, toolCount: rec.lastToolCount, lastSyncedAt,
      targetSummary: transport.type === 'stdio' ? [transport.command, ...transport.args].join(' ') : transport.url,
      status: lastStatus === 'idle' && signIn === 'signed-out' ? 'auth_required' : lastStatus,
      ...(unavailableReason ? { unavailableReason } : {}), lastError: lastError && redact(lastError, secrets),
    }
  }
  private health(id: string, lastStatus: McpServerStatus, lastError: string | null, lastToolCount: number): Promise<void> { return this.repo.updateHealth(id, { lastStatus, lastError, lastToolCount, lastSyncedAt: new Date(this.now()).toISOString() }).then(() => undefined, () => undefined) }
}
