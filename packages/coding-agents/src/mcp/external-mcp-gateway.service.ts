import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DiscoveredAgentMcpServer } from '@bitsentry-ce/components/settings/mcp-servers-client'
import {
  MCP_ARGUMENT_NAMES_ERROR, McpSecretScrubber, canonicalMcpToolName, classifyMcpToolRisk, compactToolJsonSchema, createMcpSearchIndex,
  describeMcpToolSchema, effectiveMcpToolPolicy, expandMcpEnvironmentReferences, extractAuthHeaderSecrets,
  extractMcpToolOutputText, extractUrlSecrets, fenceUntrustedTool, formatMcpToolFailure, invokeMcpToolSchema,
  listAllMcpTools, listMcpServersToolSchema, mcpArgumentNamesFit, mcpToolAnnotationsSchema, mcpToolCallResultSchema,
  mcpToolsListResultSchema, normalizeMcpGrantUrl, normalizeMcpToolDescriptors, parseMcpJsonImport, sanitizeMcpArgs,
  sanitizeMcpUrl, sanitizeMcpVariables, searchMcpTools, searchMcpToolsToolSchema,
  type DescribeMcpToolInput, type ExternalMcpGatewayPort, type InvokeMcpToolInput, type ListMcpServersInput,
  type McpAccessLevel, type McpDescribeToolResult, type McpExecutionCertainty, type McpFailureCode,
  type McpImportDroppedField, type McpImportValueToEnter, type McpInvokeToolContext, type McpPromptManifest,
  type McpRemoteTool, type McpSearchIndex, type McpSearchResult, type McpServerConfig, type McpServerRecord,
  type McpServerSignInState, type McpServerStatus, type McpServerSummary, type McpServerTransportConfig,
  type McpServerUpdate, type McpServerVariable, type McpToolDescriptor, type McpToolFailure,
  type McpToolProfile, type McpToolRiskLevel, type McpTransportType, type SearchMcpToolsInput,
} from '@bitsentry-ce/core/features/mcp'
import { MCP_STORE_KEY_PREFIX } from '@bitsentry-ce/core/features/connectors'
import { isJsonObject, isJsonValue, type JsonObject, type JsonValue } from '@bitsentry-ce/core/shared/json'
import { wrapUntrustedPromptData } from '@bitsentry-ce/core/shared/untrusted-prompt-data'
import { isRecord } from '@bitsentry-ce/core/shared/values'
import { McpHttpClient, McpHttpError, type McpHttpServerConfig } from './mcp-http-client.js'
import { McpOAuthError, McpOAuthService, McpOAuthStoredRecordSchema, type McpOAuthServerTarget, type McpOAuthStoredRecord, type McpOAuthTokens } from './mcp-oauth.js'
import { McpStdioCatalogCache, McpStdioError, McpStdioPool, computeCatalogCacheKey, computeStdioConfigFingerprint, lastingVariables, type McpStdioServerConfig } from './mcp-stdio-pool.js'

const MAX_OUT = 32 * 1024
const MAX_CATALOG_SCHEMA_BYTES = 4 * 1024 * 1024
const MIN_CATALOG_SECRET_CHARS = 8
const STALE_MS = 15 * 60_000
const MAX_AGE_MS = 4 * 60 * 60_000
const DEFAULT_ACCESS: McpAccessLevel = 'auto-accept-edits'
const PUBLIC_HOST_VARS = new Set(['HOME', 'USER', 'LOGNAME', 'USERNAME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PWD', 'PATH', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'HOSTNAME'])
const KNOWN_FIELDS = new Set(['command', 'args', 'cwd', 'url', 'serverUrl', 'type', 'transport', 'env', 'headers', 'http_headers', 'httpHeaders'])
const HTTP_CODES: Partial<Record<McpHttpError['code'], McpFailureCode>> = {
  circuit_open: 'circuit_open', unauthorized: 'auth_required', redirect_blocked: 'redirect_blocked',
  response_too_large: 'response_too_large', timeout: 'timeout', protocol_error: 'protocol_error',
  cross_origin_endpoint: 'protocol_error', invalid_destination: 'invalid_arguments',
  ssrf_blocked: 'invalid_arguments', rpc_error: 'execution_failed', http_error: 'execution_failed',
  cancelled: 'execution_failed',
}

type Env = Readonly<Record<string, string | undefined>>
type Agent = DiscoveredAgentMcpServer['sources'][number]['agent']
/** A saved server, and its transport as it runs: secret values are filled in, or empty when none is stored. */
export interface ExternalMcpServer { record: McpServerRecord; transport: McpServerTransportConfig }
export interface McpServerHealth { lastStatus: McpServerStatus; lastError: string | null; lastToolCount: number; lastSyncedAt: string }
/** Stores servers. The records it returns never hold a secret value; only an {@link ExternalMcpServer} does. */
export interface ExternalMcpServerRepository {
  hasEnabled(): Promise<boolean>
  list(): Promise<McpServerRecord[]>
  getById(id: string): Promise<McpServerRecord | null>
  getByName(name: string): Promise<McpServerRecord | null>
  getMaterialized(id: string): Promise<ExternalMcpServer | null>
  listMaterialized(records: readonly McpServerRecord[]): Promise<ExternalMcpServer[]>
  create(input: McpServerConfig): Promise<McpServerRecord>
  update(id: string, input: McpServerUpdate): Promise<{ record: McpServerRecord; destinationChanged: boolean; previousUrl: string | null }>
  setEnabled(id: string, enabled: boolean): Promise<McpServerRecord>
  delete(id: string): Promise<boolean>
  updateHealth(id: string, health: McpServerHealth): Promise<McpServerRecord>
}
interface TokenStore {
  getOAuthToken(k: string): Promise<string | null>
  getManyOAuthTokens(keys: readonly string[]): Promise<Map<string, string | null>>
  setOAuthToken(k: string, v: string): Promise<void>
  deleteOAuthToken(k: string): Promise<void>
}
export interface ExternalMcpGatewayDependencies {
  repository: ExternalMcpServerRepository
  oauthTokenStore: TokenStore
  cacheDir: string
  openExternalUrl?: (url: string) => Promise<void>
  env?: Env
  fetchImpl?: typeof fetch
  now?: () => number
  homeDir?: string
  pool?: McpStdioPool
}

type InvokeResult = { ok: true; output: string; structuredContent?: JsonObject; truncated?: boolean; durationMs: number; certainty: 'may_have_run' } | McpToolFailure
interface Runtime { cacheKey: string; transport: McpTransportType; stdio?: McpStdioServerConfig; http?: McpHttpServerConfig; secrets: Set<string>; missing: string[] }
interface Catalog { key: string; json: string; loadedAtMs: number; tools: McpRemoteTool[]; described: Map<McpAccessLevel, McpToolDescriptor[]> }
interface ServerState {
  generation: number
  catalog?: Catalog
  cacheKey?: string
  stdioFps: Set<string>
  httpCfgs: Map<string, McpHttpServerConfig>
  flow?: { flowId: string; cancel: () => Promise<void> }
  bg?: Promise<void>
  warmUp?: Promise<void>
  refresh?: { key: string; task: Promise<McpRemoteTool[]> }
}

const notRun = (code: McpFailureCode, message: string): McpToolFailure => formatMcpToolFailure({ code, certainty: 'not_run', message })
const grantKey = (name: string, url: string) => {
  const digest = createHash('sha256').update(`${name.trim()}\0${normalizeMcpGrantUrl(url)}`).digest('hex').slice(0, 32)
  return `${MCP_STORE_KEY_PREFIX}oauth:${digest}`
}
const fence = <T extends { title?: string; description: string; inputSchema?: JsonObject }>(tool: T): T => fenceUntrustedTool(tool, wrapUntrustedPromptData)
const riskOf = (rec: McpServerRecord, tool: McpRemoteTool): McpToolRiskLevel => classifyMcpToolRisk(mcpToolAnnotationsSchema.safeParse(tool.annotations).data, rec.trustReadOnlyHints)
const describeTools = (rec: McpServerRecord, tools: readonly McpRemoteTool[], access: McpAccessLevel): McpToolDescriptor[] =>
  normalizeMcpToolDescriptors(tools, { serverId: rec.id, serverName: rec.name, trustReadOnlyHints: rec.trustReadOnlyHints, nameOf: canonicalMcpToolName, policyOf: (name, risk) => effectiveMcpToolPolicy(risk, name, rec.toolPolicy, access) })

function fenceJson(value: JsonValue): JsonValue {
  if (typeof value === 'string') return wrapUntrustedPromptData(value)
  if (Array.isArray(value)) return value.map(fenceJson)
  if (!isJsonObject(value)) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fenceJson(v)]))
}

function parseJsonSafe(raw: string): JsonValue | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isJsonValue(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function scrubCatalogTool(t: McpRemoteTool, scrubber: McpSecretScrubber): McpRemoteTool | null {
  if (scrubber.text(t.name, 1_024).text !== t.name) return null
  const cleaned: McpRemoteTool = { ...t }
  if (t.title) cleaned.title = scrubber.text(t.title, 256).text
  if (t.description) cleaned.description = scrubber.text(t.description, MAX_OUT).text
  if (t.inputSchema) {
    const schema = scrubber.json(compactToolJsonSchema(t.inputSchema), MAX_CATALOG_SCHEMA_BYTES)
    if (!schema || !isJsonObject(schema)) return null
    cleaned.inputSchema = schema
  }
  if (t.outputSchema) {
    const schema = scrubber.json(compactToolJsonSchema(t.outputSchema), MAX_CATALOG_SCHEMA_BYTES)
    if (schema && isJsonObject(schema)) cleaned.outputSchema = schema
    else delete cleaned.outputSchema
  }
  if (t.annotations) {
    const ann = scrubber.json(t.annotations, 4_096)
    cleaned.annotations = ann && isJsonObject(ann) ? ann : {}
  }
  return cleaned
}

function scrubCatalogTools(tools: McpRemoteTool[], sensitive: readonly string[]): McpRemoteTool[] {
  const catalogSecrets = sensitive.filter((s) => s.trim().length >= MIN_CATALOG_SECRET_CHARS)
  if (catalogSecrets.length === 0) return tools
  const scrubber = new McpSecretScrubber(catalogSecrets)
  const out: McpRemoteTool[] = []
  for (const t of tools) {
    const cleaned = scrubCatalogTool(t, scrubber)
    if (cleaned) out.push(cleaned)
  }
  return out
}

function checkPolicyGate(serverName: string, toolName: string, risk: McpToolRiskLevel, mode: string, profile?: McpToolProfile): McpToolFailure | null {
  if (mode === 'deny') return notRun('policy_denied', `Tool "${toolName}" on "${serverName}" is denied by policy.`)
  if (profile === 'runbook_step' && risk !== 'read') {
    return notRun('policy_denied', `Tool "${toolName}" is blocked in runbook steps because only read-only tools are allowed.`)
  }
  return null
}

function addSensitiveSecrets(raw: string, expanded: string, secrets: Set<string>, headerTokens: boolean): void {
  secrets.add(raw)
  secrets.add(expanded)
  if (headerTokens) for (const tok of extractAuthHeaderSecrets(expanded)) secrets.add(tok)
}

function expandVars(vars: readonly McpServerVariable[], hostEnv: Env, secrets: Set<string>, missing: Set<string>, headerTokens: boolean): Record<string, string> {
  const out = new Map<string, string>()
  for (const { name, value, sensitive } of vars) {
    if (sensitive && !value.trim()) {
      missing.add(name)
      continue
    }
    const exp = expandMcpEnvironmentReferences(value, hostEnv)
    if (sensitive) addSensitiveSecrets(value, exp.value, secrets, headerTokens)
    for (const unset of exp.missing) missing.add(unset)
    if (exp.missing.length === 0) out.set(name, exp.value)
  }
  return Object.fromEntries(out)
}

interface ExpandedTransport { env: Record<string, string>; args: string[]; headers: Record<string, string> }

function expandTransport(transport: McpServerTransportConfig, hostEnv: Env, secrets: Set<string>, missing: Set<string>): ExpandedTransport {
  if (transport.type === 'stdio') {
    const env = expandVars(transport.env, hostEnv, secrets, missing, false)
    const argEnv = { ...hostEnv, ...env }
    const args = transport.args.map((arg) => {
      const exp = expandMcpEnvironmentReferences(arg, argEnv)
      for (const unset of exp.missing) missing.add(unset)
      for (const used of exp.resolvedNames) {
        const val = hostEnv[used]?.trim()
        if (!Object.hasOwn(env, used) && !PUBLIC_HOST_VARS.has(used.toUpperCase()) && val && val.length >= 4) secrets.add(val)
      }
      return exp.value
    })
    return { env, args, headers: {} }
  }
  for (const s of extractUrlSecrets(transport.url)) if (s.trim().length >= 4) secrets.add(s)
  const headers = expandVars(transport.headers, hostEnv, secrets, missing, true)
  if (transport.oauth?.clientSecret?.value) secrets.add(transport.oauth.clientSecret.value)
  return { env: {}, args: [], headers }
}

function mapErr(err: unknown, secrets: Iterable<string>, fallback: McpExecutionCertainty): McpToolFailure {
  const msg = (m: string) => new McpSecretScrubber(secrets).message(m) || 'MCP tool execution failed.'
  if (err instanceof McpStdioError) {
    let code: McpFailureCode = 'server_unreachable'
    if (err.code === 'timeout') code = 'timeout'
    else if (err.code === 'protocol_error') code = 'protocol_error'
    else if (err.code === 'rpc_error' || err.code === 'cancelled') code = 'execution_failed'
    return formatMcpToolFailure({ code, certainty: err.certainty, message: msg(err.message) })
  }
  if (err instanceof McpHttpError) {
    return formatMcpToolFailure({
      code: HTTP_CODES[err.code] ?? 'server_unreachable',
      certainty: err.certainty,
      message: msg(err.message),
      ...(err.code === 'unauthorized' ? { remediation: 'Sign in to this MCP server and retry.' } : {}),
    })
  }
  if (err instanceof McpOAuthError) {
    return formatMcpToolFailure({ code: 'auth_required', certainty: 'not_run', message: msg(err.message), remediation: 'Reconnect OAuth and retry.' })
  }
  return formatMcpToolFailure({ code: 'execution_failed', certainty: fallback, message: msg(err instanceof Error ? err.message : 'MCP tool execution failed.') })
}

function stripTomlComment(raw: string): string {
  let quote = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? ''
    if (quote) {
      if (ch === quote && raw[i - 1] !== '\\') quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '#') return raw.slice(0, i).trim()
  }
  return raw.trim()
}

function splitTomlEntries(raw: string): string[] {
  const parts: string[] = []
  let start = 0
  let quote = ''
  let depth = 0
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? ''
    if (quote) {
      if (ch === quote && raw[i - 1] !== '\\') quote = ''
    } else if ('"\''.includes(ch)) quote = ch
    else if ('[{'.includes(ch)) depth += 1
    else if (']}'.includes(ch)) depth = Math.max(0, depth - 1)
    else if (ch === ',' && depth === 0) {
      parts.push(raw.slice(start, i))
      start = i + 1
    }
  }
  parts.push(raw.slice(start))
  return parts
}

const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, '')

function parseTomlValue(vr: string): JsonValue | undefined {
  if (vr === 'true' || vr === 'false') return vr === 'true'
  if (vr.startsWith('[')) {
    const p = parseJsonSafe(vr)
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : undefined
  }
  if (vr.startsWith('{') && vr.endsWith('}')) {
    const obj: JsonObject = {}
    for (const part of splitTomlEntries(vr.slice(1, -1))) {
      const eq = part.indexOf('=')
      if (eq === -1) continue
      const k = unquote(part.slice(0, eq))
      const v = parseTomlValue(part.slice(eq + 1).trim())
      if (k && v !== undefined) obj[k] = v
    }
    return obj
  }
  return unquote(vr)
}

function applyTomlLine(map: Map<string, JsonObject>, cur: readonly string[], line: string): void {
  const eq = line.indexOf('=')
  if (cur[0] !== 'mcp_servers' || !cur[1] || eq === -1) return
  const val = parseTomlValue(line.slice(eq + 1).trim())
  if (val === undefined) return
  const k = unquote(line.slice(0, eq))
  const rec = map.get(cur[1]) ?? {}
  map.set(cur[1], rec)
  if (cur[2]) {
    const sub = rec[cur[2]]
    rec[cur[2]] = { ...(isJsonObject(sub) ? sub : {}), [k]: val }
  } else rec[k] = val
}

function parseCodexToml(text: string): Array<[string, JsonObject]> {
  const map = new Map<string, JsonObject>()
  let cur: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = stripTomlComment(raw)
    if (!line) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      cur = line.slice(1, -1).split('.').map(unquote)
      if (cur[0] === 'mcp_servers' && cur[1] && !map.has(cur[1])) map.set(cur[1], {})
    } else applyTomlLine(map, cur, line)
  }
  return [...map.entries()]
}

function inferDiscoveredTransport(obj: JsonObject, command?: string, rawUrl?: string): McpTransportType | null {
  const kind = typeof obj.type === 'string' ? obj.type : obj.transport
  if (kind === 'sse' || kind === 'stdio') return kind
  if (kind === 'http' || kind === 'streamable-http' || kind === 'streamableHttp' || rawUrl) return 'http'
  return command ? 'stdio' : null
}

function recordDiscoveredServer(byFp: Map<string, DiscoveredAgentMcpServer>, source: { agent: Agent; filePath: string; serverName: string }, obj: JsonObject): void {
  const { serverName: name } = source
  const command = typeof obj.command === 'string' && obj.command ? obj.command : undefined
  const rawUrl = [obj.url, obj.serverUrl].find((v): v is string => typeof v === 'string')
  const transport = inferDiscoveredTransport(obj, command, rawUrl)
  if (!transport) return
  const needed: McpImportValueToEnter[] = []
  const dropped: McpImportDroppedField[] = []
  const toMap = (vs: readonly McpServerVariable[]) => Object.fromEntries(vs.map((v) => [v.name, { value: v.value, sensitive: v.sensitive }]))
  const envMap = toMap(sanitizeMcpVariables(name, 'env', obj.env, needed, dropped))
  const headers = toMap(sanitizeMcpVariables(name, 'header', obj.headers ?? obj.http_headers ?? obj.httpHeaders, needed, dropped))
  const args = obj.args === undefined ? undefined : sanitizeMcpArgs(name, obj.args, needed, dropped)
  const url = rawUrl ? sanitizeMcpUrl(name, rawUrl, needed) : undefined
  const cwd = typeof obj.cwd === 'string' && obj.cwd ? obj.cwd : undefined
  const fingerprint = createHash('sha256').update(JSON.stringify([transport, command ?? '', args ?? [], cwd ?? '', url ?? '', Object.keys(envMap).sort(), Object.keys(headers).sort()])).digest('hex')
  const ex = byFp.get(fingerprint)
  if (ex) {
    ex.sources.push(source)
    return
  }
  byFp.set(fingerprint, {
    fingerprint, name, transport, command, args, cwd, url, env: envMap, headers,
    valuesToEnter: needed.map((n) => ({ kind: n.target, key: n.name })),
    dropped: [...Object.keys(obj).filter((k) => !KNOWN_FIELDS.has(k)), ...dropped.map((d) => d.key)].sort(),
    sources: [source],
  })
}

async function scanAgents(home: string, env: Env): Promise<DiscoveredAgentMcpServer[]> {
  const byFp = new Map<string, DiscoveredAgentMcpServer>()
  const targets: Array<[Agent, string, boolean?]> = [
    ['claude', join(home, '.claude.json')],
    ['codex', join(env.CODEX_HOME?.trim() || join(home, '.codex'), 'config.toml'), true],
    ['cursor', join(home, '.cursor', 'mcp.json')],
    ['antigravity', join(home, '.gemini', 'antigravity', 'mcp_config.json')],
    ['kiro', join(home, '.kiro', 'settings', 'mcp.json')],
  ]
  for (const [agent, filePath, toml] of targets) {
    const raw = await readFile(filePath, 'utf8').catch(() => null)
    if (!raw) continue
    let entries: Array<[string, JsonObject]> = []
    if (toml) entries = parseCodexToml(raw)
    else {
      const root = parseJsonSafe(raw)
      if (isRecord(root) && isRecord(root.mcpServers)) {
        entries = Object.entries(root.mcpServers).filter((e): e is [string, JsonObject] => isRecord(e[1]))
      }
    }
    for (const [serverName, obj] of entries) recordDiscoveredServer(byFp, { agent, filePath, serverName }, obj)
  }
  return [...byFp.values()]
}

/** Manages Desktop external MCP servers, tool discovery, search, OAuth, and policy-gated invocation. */
export class ExternalMcpGatewayService implements ExternalMcpGatewayPort {
  private readonly env: Env
  private readonly now: () => number
  private readonly pool: McpStdioPool
  private readonly http: McpHttpClient
  private readonly oauth: McpOAuthService
  private readonly cache: McpStdioCatalogCache
  private readonly states = new Map<string, ServerState>()
  private readonly indexes = new Map<McpAccessLevel, McpSearchIndex>()
  private destroyed = false

  constructor(private readonly d: ExternalMcpGatewayDependencies) {
    this.env = d.env ?? process.env
    this.now = d.now ?? Date.now
    this.pool = d.pool ?? new McpStdioPool({ baseEnv: this.env, now: this.now })
    this.http = new McpHttpClient({ fetchImpl: d.fetchImpl, now: this.now })
    this.oauth = new McpOAuthService({
      store: {
        load: async (k) => {
          const r = await d.oauthTokenStore.getOAuthToken(k)
          return r ? (McpOAuthStoredRecordSchema.safeParse(parseJsonSafe(r)).data ?? null) : null
        },
        save: (k, r) => d.oauthTokenStore.setOAuthToken(k, JSON.stringify(r)),
        delete: (k) => d.oauthTokenStore.deleteOAuthToken(k),
      },
      fetchImpl: d.fetchImpl,
      now: this.now,
    })
    this.cache = new McpStdioCatalogCache({ cacheDir: d.cacheDir, now: this.now })
  }

  private stateOf(id: string): ServerState {
    let st = this.states.get(id)
    if (!st) {
      st = { generation: 0, stdioFps: new Set(), httpCfgs: new Map() }
      this.states.set(id, st)
    }
    return st
  }

  private freshCatalog(id: string): Catalog | undefined {
    const cat = this.states.get(id)?.catalog
    return cat && this.now() - cat.loadedAtMs < MAX_AGE_MS ? cat : undefined
  }

  hasEnabledServers(): Promise<boolean> {
    return this.d.repository.hasEnabled()
  }

  async getPromptManifest(o?: { accessLevel?: McpAccessLevel; toolProfile?: McpToolProfile }): Promise<McpPromptManifest> {
    const enabled = (await this.d.repository.list()).filter((r) => r.enabled)
    const servers = enabled.map((r) => ({ name: r.name, toolCount: r.lastToolCount }))
    this.evictExpired(enabled)
    if (enabled.length === 0 || enabled.reduce((s, r) => s + r.lastToolCount, 0) > 20 || enabled.some((r) => !this.freshCatalog(r.id))) {
      return { servers, inlineTools: [] }
    }
    const access = o?.accessLevel ?? DEFAULT_ACCESS
    const readOnlyOnly = o?.toolProfile === 'runbook_step'
    const inlineTools = enabled.flatMap((rec) =>
      this.searchable(rec, access)
        .filter((t) => !readOnlyOnly || t.riskLevel === 'read')
        .map(({ serverName, toolName, description, inputSchema, riskLevel }) => ({ serverName, toolName, description, inputSchema, riskLevel })),
    )
    return { servers, inlineTools: inlineTools.length <= 20 ? inlineTools : [] }
  }

  async listServers(input?: ListMcpServersInput): Promise<McpServerSummary[]> {
    const { includeDisabled } = listMcpServersToolSchema.parse(input ?? {})
    const records = (await this.d.repository.list()).filter((r) => includeDisabled || r.enabled)
    if (records.length === 0) return []
    const remoteKeys = records.flatMap((r) => (r.transport.type === 'stdio' ? [] : [grantKey(r.name, r.transport.url)]))
    const hasSensitive = (r: McpServerRecord) =>
      r.transport.type === 'stdio' ? r.transport.env.some((v) => v.sensitive) : r.transport.headers.some((h) => h.sensitive) || r.transport.oauth?.clientSecret !== undefined
    const [oauthRecords, matList] = await Promise.all([
      this.loadOAuthBatch(remoteKeys),
      this.d.repository.listMaterialized(records.filter((r) => hasSensitive(r) && (r.enabled || Boolean(r.lastError)))),
    ])
    const materialized = new Map(matList.map((s) => [s.record.id, s]))
    return records.map((rec) => this.buildSummary(rec, materialized.get(rec.id), oauthRecords))
  }

  async listServerTools(id: string): Promise<McpToolDescriptor[]> {
    const { server, rt } = await this.loadById(id)
    return describeTools(server.record, await this.loadTools(server, rt), DEFAULT_ACCESS)
  }

  async searchTools(input: SearchMcpToolsInput, o?: { accessLevel?: McpAccessLevel; toolProfile?: McpToolProfile }): Promise<McpSearchResult> {
    const request = searchMcpToolsToolSchema.parse(input)
    const access = o?.accessLevel ?? DEFAULT_ACCESS
    const readOnlyOnly = request.readOnlyOnly === true || o?.toolProfile === 'runbook_step'
    const enabled = (await this.d.repository.list()).filter((r) => r.enabled)
    this.evictExpired(enabled)
    const cold = enabled.filter((r) => !this.freshCatalog(r.id))
    if (cold.length > 0) await Promise.all((await this.d.repository.listMaterialized(cold)).map((srv) => this.warmUp(srv)))
    let index = this.indexes.get(access)
    if (!index) {
      index = createMcpSearchIndex(enabled.flatMap((record) => this.searchable(record, access)))
      this.indexes.set(access, index)
    }
    const res = searchMcpTools(index, { ...request, readOnlyOnly })
    return { ...res, items: res.items.map(fence) }
  }

  async describeTool(input: DescribeMcpToolInput, o?: { accessLevel?: McpAccessLevel; toolProfile?: McpToolProfile }): Promise<McpDescribeToolResult> {
    const parsed = describeMcpToolSchema.safeParse(input)
    if (!parsed.success) return notRun('invalid_arguments', parsed.error.message)
    if (this.destroyed) return notRun('server_unreachable', 'MCP gateway has been destroyed.')
    const rec = await this.d.repository.getByName(parsed.data.serverName)
    if (!rec) return notRun('tool_not_found', `MCP server "${parsed.data.serverName}" was not found.`)
    if (!rec.enabled) return notRun('server_disabled', `MCP server "${rec.name}" is disabled.`)
    let rawTool = this.freshCatalog(rec.id)?.tools.find((t) => t.name === parsed.data.toolName)
    let targetRec = rec
    if (!rawTool) {
      const found = await this.findTool(parsed)
      if ('ok' in found) return found
      rawTool = found.tool
      targetRec = found.server.record
    }
    const [described] = describeTools(targetRec, [rawTool], o?.accessLevel ?? DEFAULT_ACCESS)
    return checkPolicyGate(targetRec.name, rawTool.name, described.riskLevel, described.policyMode, o?.toolProfile) ?? { ok: true, tool: fence(described) }
  }

  async invokeTool(input: InvokeMcpToolInput, ctx?: McpInvokeToolContext): Promise<InvokeResult> {
    const p = invokeMcpToolSchema.safeParse(input)
    const found = await this.findTool(p, ctx)
    if ('ok' in found) return found
    const args = p.data?.arguments ?? {}
    const { server, tool } = found
    const riskLevel = riskOf(server.record, tool)
    const mode = effectiveMcpToolPolicy(riskLevel, tool.name, server.record.toolPolicy, ctx?.accessLevel ?? DEFAULT_ACCESS)
    const blocked = checkPolicyGate(server.record.name, tool.name, riskLevel, mode, ctx?.toolProfile)
    if (blocked) return blocked
    if (mode === 'approve' && ctx?.approved !== true) {
      if (!mcpArgumentNamesFit(tool.inputSchema, args)) return notRun('invalid_arguments', MCP_ARGUMENT_NAMES_ERROR)
      return { ...notRun('approval_required', `Tool "${tool.name}" requires approval.`), riskLevel, serverId: server.record.id, configRevision: server.record.revision }
    }
    return this.execute(found, args, riskLevel === 'read', ctx)
  }

  async probeServer(id: string): Promise<{ ok: boolean; status: McpServerStatus; toolCount: number; durationMs: number; error?: string }> {
    const t0 = this.now()
    const server = await this.reqMat(id)
    const rt = await this.resolve(server)
    const toolCount = server.record.lastToolCount
    const fail = async (status: McpServerStatus, error: string) => {
      await this.health(id, status, error, toolCount)
      return { ok: false, status, toolCount, durationMs: Math.max(0, this.now() - t0), error }
    }
    if (rt.missing.length > 0) return fail('auth_required', `Missing required secret values: ${rt.missing.join(', ')}`)
    try {
      const tools = await this.refreshCache(server, rt, true)
      return { ok: true, status: 'connected', toolCount: tools.length, durationMs: Math.max(0, this.now() - t0) }
    } catch (e) {
      const f = mapErr(e, rt.secrets, 'not_run')
      let status: McpServerStatus = 'error'
      if (f.code === 'auth_required') status = 'auth_required'
      else if (f.code === 'server_unreachable' || f.code === 'timeout' || f.code === 'circuit_open') status = 'disconnected'
      return fail(status, f.message)
    }
  }

  async refreshServerTools(id: string): Promise<McpToolDescriptor[]> {
    const { server, rt } = await this.loadById(id)
    try {
      return describeTools(server.record, await this.refreshCache(server, rt, true), DEFAULT_ACCESS)
    } catch (e) {
      const f = mapErr(e, rt.secrets, 'not_run')
      await this.health(id, f.code === 'auth_required' ? 'auth_required' : 'error', f.message, server.record.lastToolCount)
      throw new Error(f.message, { cause: e })
    }
  }

  async importJson(rawJson: string, enable: boolean): Promise<{ imported: McpServerRecord[]; skipped: Array<{ name: string; reason: string }>; valuesToEnter: McpImportValueToEnter[]; dropped: McpImportDroppedField[] }> {
    const { servers, rejected: skipped, valuesToEnter, dropped } = parseMcpJsonImport(rawJson)
    const imported: McpServerRecord[] = []
    for (const server of servers) {
      const vars = server.transport.type === 'stdio' ? server.transport.env : [...server.transport.headers, ...(server.transport.oauth?.clientSecret ? [server.transport.oauth.clientSecret] : [])]
      const incomplete = valuesToEnter.some((m) => m.server === server.name) || vars.some((v) => v.sensitive && !v.value.trim())
      if (await this.d.repository.getByName(server.name)) skipped.push({ name: server.name, reason: 'An MCP server with this name already exists.' })
      else imported.push(await this.d.repository.create({ ...server, enabled: enable && !incomplete }))
    }
    this.indexes.clear()
    return { imported, skipped, valuesToEnter, dropped }
  }

  discoverAgentServers(): Promise<DiscoveredAgentMcpServer[]> {
    return scanAgents(this.d.homeDir ?? homedir(), this.env)
  }

  async startOAuth(id: string, o: { mode?: 'loopback' | 'paste-back'; scopes?: readonly string[]; openBrowser?: boolean } = {}): Promise<{ flowId: string; authorizationUrl: string; redirectUri: string; mode: 'loopback' | 'paste-back'; waitForCallback?: () => Promise<McpOAuthTokens>; cancel: () => Promise<void> }> {
    const server = await this.reqMat(id)
    const st = this.stateOf(id)
    const mode = o.mode ?? 'loopback'
    await st.flow?.cancel()
    const s = await this.oauth.startSignIn(this.oauthTarget(server), { mode, scopes: o.scopes })
    const clear = () => {
      if (st.flow?.flowId === s.flowId) st.flow = undefined
    }
    const cancel = async () => {
      clear()
      await s.cancel()
    }
    const raced = st.flow
    st.flow = { flowId: s.flowId, cancel }
    await raced?.cancel()
    if (o.openBrowser !== false) await this.d.openExternalUrl?.(s.authorizationUrl)
    const base = { flowId: s.flowId, authorizationUrl: s.authorizationUrl, redirectUri: s.redirectUri, mode, cancel }
    const wait = s.waitForCallback
    if (!wait) return base
    return {
      ...base,
      waitForCallback: async () => {
        try {
          const t = await wait()
          clear()
          await this.afterOAuthChange(server, 'idle')
          return t
        } catch (e) {
          clear()
          throw e
        }
      },
    }
  }

  async completeOAuth(id: string, callbackUrl: string): Promise<McpOAuthTokens> {
    const server = await this.reqMat(id)
    const st = this.stateOf(id)
    const flowId = st.flow?.flowId
    if (!flowId) throw new Error(`No active OAuth flow for "${server.record.name}".`)
    try {
      const t = await this.oauth.completeSignIn(flowId, callbackUrl)
      st.flow = undefined
      await this.afterOAuthChange(server, 'idle')
      return t
    } catch (e) {
      if (!this.oauth.hasFlow(flowId)) st.flow = undefined
      throw e
    }
  }

  async signOutOAuth(id: string): Promise<void> {
    const server = await this.reqMat(id)
    this.stateOf(id).flow = undefined
    await this.oauth.signOut(this.oauthTarget(server).serverKey)
    await this.afterOAuthChange(server, 'auth_required')
  }

  /** Deletes the grant of an endpoint this server no longer uses. */
  signOutOAuthGrant(serverName: string, serverUrl: string): Promise<void> {
    return this.oauth.signOut(grantKey(serverName, serverUrl))
  }

  async notifyServerChanged(id: string, previousUrl?: string | null): Promise<void> {
    await this.invalidateServer(id, true, await this.d.repository.getMaterialized(id), previousUrl)
  }

  reset(): Promise<void> {
    return this.cleanup(false)
  }

  destroy(): Promise<void> {
    this.destroyed = true
    return this.cleanup(true)
  }

  private async cleanup(closing: boolean): Promise<void> {
    await (closing ? this.pool.close() : this.pool.reset())
    this.http.close()
    await (closing ? this.oauth.dispose() : this.oauth.reset())
    await Promise.allSettled([...this.states.values()].flatMap((s) => (s.bg ? [s.bg] : [])))
    this.states.clear()
    this.indexes.clear()
  }

  private async invalidateServer(id: string, cancelFlow: boolean, server: ExternalMcpServer | null, previousUrl?: string | null): Promise<void> {
    this.dropCatalog(id)
    const st = this.states.get(id)
    const oldKey = st?.cacheKey
    if (st) {
      await Promise.all([...st.stdioFps].map((f) => this.pool.close(f)))
      st.stdioFps.clear()
      for (const c of st.httpCfgs.values()) this.http.close(c)
      st.httpCfgs.clear()
      st.cacheKey = undefined
      if (oldKey) await this.cache.delete(oldKey)
      if (cancelFlow) {
        await st.flow?.cancel()
        st.flow = undefined
      }
    }
    if (server) {
      const rt = await this.resolve(server)
      if (rt.cacheKey !== oldKey) await this.cache.delete(rt.cacheKey)
      if (previousUrl) this.http.close({ name: server.record.name, url: previousUrl, transport: server.record.transport.type === 'sse' ? 'sse' : 'streamable-http' })
    }
  }

  private async afterOAuthChange(server: ExternalMcpServer, status: McpServerStatus): Promise<void> {
    await this.invalidateServer(server.record.id, false, server)
    await this.health(server.record.id, status, null, server.record.lastToolCount)
  }

  private dropCatalog(id: string): void {
    const st = this.stateOf(id)
    st.generation += 1
    st.catalog = undefined
    this.indexes.clear()
  }

  private evictExpired(records: readonly McpServerRecord[]): void {
    let evicted = false
    for (const rec of records) {
      const st = this.states.get(rec.id)
      if (st?.catalog && !this.freshCatalog(rec.id)) {
        st.catalog = undefined
        evicted = true
      }
    }
    if (evicted) this.indexes.clear()
  }

  private setCatalog(id: string, key: string, tools: McpRemoteTool[], loadedAtMs = this.now(), generation?: number): void {
    const st = this.stateOf(id)
    if (generation !== undefined && st.generation !== generation) return
    const json = JSON.stringify(tools)
    if (this.freshCatalog(id)?.key === key && st.catalog?.json === json) {
      st.catalog.loadedAtMs = loadedAtMs
      return
    }
    st.catalog = { key, json, loadedAtMs, tools, described: new Map() }
    this.indexes.clear()
  }

  private searchable(record: McpServerRecord, access: McpAccessLevel): McpToolDescriptor[] {
    const cat = this.freshCatalog(record.id)
    if (!cat) return []
    let tools = cat.described.get(access)
    if (!tools) {
      tools = describeTools(record, cat.tools, access).filter((t) => t.policyMode !== 'deny')
      cat.described.set(access, tools)
    }
    return tools
  }

  private async reqMat(id: string): Promise<ExternalMcpServer> {
    const server = await this.d.repository.getMaterialized(id)
    if (!server) throw new Error(`MCP server not found: ${id}`)
    return server
  }

  private async loadOAuthBatch(keys: readonly string[]): Promise<Map<string, McpOAuthStoredRecord | null>> {
    const out = new Map<string, McpOAuthStoredRecord | null>()
    if (keys.length === 0) return out
    const rawMap = await this.d.oauthTokenStore.getManyOAuthTokens([...new Set(keys)]).catch(() => new Map<string, string | null>())
    for (const [k, raw] of rawMap) out.set(k, raw ? (McpOAuthStoredRecordSchema.safeParse(parseJsonSafe(raw)).data ?? null) : null)
    return out
  }

  private async loadById(id: string): Promise<{ server: ExternalMcpServer; rt: Runtime }> {
    const server = await this.reqMat(id)
    const rt = await this.resolve(server)
    if (rt.missing.length > 0) throw new Error(`Missing required secret values: ${rt.missing.join(', ')}`)
    return { server, rt }
  }

  private warmUp(server: ExternalMcpServer): Promise<void> {
    const st = this.stateOf(server.record.id)
    if (this.freshCatalog(server.record.id)) return Promise.resolve()
    if (st.warmUp) return st.warmUp
    const wait = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(server.record.timeoutMs, 5_000))
      timer.unref?.()
      this.resolve(server)
        .then((rt) => (rt.missing.length === 0 ? this.loadTools(server, rt) : undefined))
        .catch(async (e: unknown) => {
          if (e instanceof McpOAuthError || (e instanceof McpHttpError && e.code === 'unauthorized')) {
            await this.health(server.record.id, 'auth_required', 'Authentication required.', server.record.lastToolCount)
          }
        })
        .finally(() => {
          clearTimeout(timer)
          if (st.warmUp === wait) st.warmUp = undefined
          resolve()
        })
    })
    st.warmUp = wait
    return wait
  }

  private oauthTarget({ record: { name }, transport }: ExternalMcpServer): McpOAuthServerTarget {
    if (transport.type === 'stdio') throw new Error(`MCP server "${name}" does not support OAuth on stdio.`)
    return { serverKey: grantKey(name, transport.url), serverUrl: transport.url, ...(transport.oauth ? { oauth: { ...transport.oauth, clientSecret: transport.oauth.clientSecret?.value || undefined } } : {}) }
  }

  private async findTool(input: { data?: DescribeMcpToolInput; error?: Error }, ctx?: McpInvokeToolContext): Promise<{ server: ExternalMcpServer; rt: Runtime; tool: McpRemoteTool } | McpToolFailure> {
    if (!input.data) return notRun('invalid_arguments', input.error?.message ?? 'Invalid arguments.')
    if (this.destroyed) return notRun('server_unreachable', 'MCP gateway has been destroyed.')
    const rec = await this.d.repository.getByName(input.data.serverName)
    if (rec && !rec.enabled) return notRun('server_disabled', `MCP server "${rec.name}" is disabled.`)
    const server = rec && (await this.d.repository.getMaterialized(rec.id))
    if (!server) return notRun('tool_not_found', `MCP server "${input.data.serverName}" was not found.`)
    const rt = await this.resolve(server)
    if (rt.missing.length > 0) return notRun('auth_required', `Missing required secret values: ${rt.missing.join(', ')}`)
    const { id, name, revision } = server.record
    if (ctx?.approved === true && (ctx.expectedServerId !== id || ctx.expectedRevision !== revision)) {
      return notRun('approval_required', `MCP server "${name}" changed after this call was approved. Nothing ran. Call the tool again to ask for a new approval.`)
    }
    try {
      const tool = (await this.loadTools(server, rt)).find((t) => t.name === input.data?.toolName)
      return tool ? { server, rt, tool } : notRun('tool_not_found', `Tool "${input.data.toolName}" was not found.`)
    } catch (e) {
      return mapErr(e, rt.secrets, 'not_run')
    }
  }

  private async resolve(server: ExternalMcpServer): Promise<Runtime> {
    const { record: { id, name, revision, timeoutMs }, transport } = server
    const st = this.stateOf(id)
    const secrets = new Set<string>()
    const missing = new Set<string>()
    const { env, args, headers } = expandTransport(transport, this.env, secrets, missing)
    if (transport.type === 'stdio') {
      const cacheKey = computeCatalogCacheKey({ name, command: transport.command, args: transport.args, cwd: transport.cwd, env })
      const stdio: McpStdioServerConfig = {
        name, command: transport.command, args, ...(transport.cwd ? { cwd: transport.cwd } : {}), env, revision, requestTimeoutMs: timeoutMs, listenerKey: id,
        onToolsListChanged: () => {
          if (!this.destroyed) {
            this.dropCatalog(id)
            this.cache.delete(cacheKey).catch(() => undefined)
          }
        },
      }
      st.cacheKey = cacheKey
      st.stdioFps.add(computeStdioConfigFingerprint(stdio))
      return { cacheKey, transport: 'stdio', stdio, secrets, missing: [...missing] }
    }
    const cacheKey = createHash('sha256').update(JSON.stringify([name, transport.type, transport.url, lastingVariables(headers)])).digest('hex')
    const target = this.oauthTarget(server)
    const recordAuth = (header: string | undefined) => {
      if (header) {
        secrets.add(header)
        for (const tok of extractAuthHeaderSecrets(header)) secrets.add(tok)
      }
      return header
    }
    const http: McpHttpServerConfig = {
      name, url: transport.url, transport: transport.type === 'sse' ? 'sse' : 'streamable-http', headers, requestTimeoutMs: timeoutMs,
      getAuthorizationHeader: async () => recordAuth(await this.oauth.getAuthorizationHeader(target)),
      refreshAuthorization: async (h) => recordAuth(await this.oauth.handleUnauthorized(target, h)),
    }
    st.cacheKey = cacheKey
    st.httpCfgs.set(`${http.transport}|${name}|${transport.url}`, http)
    return { cacheKey, transport: transport.type, http, secrets, missing: [...missing] }
  }

  private async loadTools(server: ExternalMcpServer, rt: Runtime): Promise<McpRemoteTool[]> {
    const st = this.stateOf(server.record.id)
    const scheduleBg = () => {
      if (!this.destroyed && !st.bg) {
        st.bg = this.refreshCache(server, rt).then(() => undefined, () => undefined).finally(() => {
          st.bg = undefined
        })
      }
    }
    const mem = st.catalog
    if (mem?.key === rt.cacheKey) {
      const age = this.now() - mem.loadedAtMs
      if (age < STALE_MS) return mem.tools
      if (age < MAX_AGE_MS) {
        scheduleBg()
        return mem.tools
      }
      return this.refreshCache(server, rt)
    }
    const gen = st.generation
    const disk = await this.cache.read(rt.cacheKey)
    if (this.destroyed || st.generation !== gen) return []
    if (!disk.entry) return this.refreshCache(server, rt, false, gen)
    const tools = scrubCatalogTools(disk.entry.tools, [...rt.secrets])
    this.setCatalog(server.record.id, rt.cacheKey, tools, disk.entry.updatedAtMs, gen)
    if (disk.status === 'stale') scheduleBg()
    return tools
  }

  private refreshCache(server: ExternalMcpServer, rt: Runtime, bypassBreaker = false, expectedGen?: number): Promise<McpRemoteTool[]> {
    const { id, timeoutMs } = server.record
    const st = this.stateOf(id)
    const gen = expectedGen ?? st.generation
    if (this.destroyed || st.generation !== gen) return Promise.resolve([])
    const key = `${rt.cacheKey}:${String(gen)}`
    if (st.refresh?.key === key) return st.refresh.task
    const task = (async (): Promise<McpRemoteTool[]> => {
      const { tools: rawTools, nextCursor } = await listAllMcpTools(async (params) => {
        if (rt.stdio) return this.pool.call(rt.stdio, 'tools/list', params, mcpToolsListResultSchema, { timeoutMs })
        return rt.http ? this.http.call(rt.http, 'tools/list', params, mcpToolsListResultSchema, { readOnly: true, bypassBreaker, timeoutMs }) : { tools: [] }
      }, { maxPages: 50 })
      const sensitive = [...rt.secrets]
      const tools = scrubCatalogTools(rawTools, sensitive)
      if (this.destroyed || st.generation !== gen) return tools
      await this.cache.write({ key: rt.cacheKey, transport: rt.transport, tools: rawTools, nextCursor, sensitiveValues: sensitive })
      this.setCatalog(id, rt.cacheKey, tools, this.now(), gen)
      await this.health(id, 'connected', null, tools.length)
      return tools
    })().finally(() => {
      if (st.refresh?.task === task) st.refresh = undefined
    })
    st.refresh = { key, task }
    return task
  }

  private async execute({ server, rt, tool }: { server: ExternalMcpServer; rt: Runtime; tool: McpRemoteTool }, args: JsonObject, readOnly: boolean, ctx?: McpInvokeToolContext): Promise<InvokeResult> {
    const t0 = this.now()
    const opts = { timeoutMs: server.record.timeoutMs, signal: ctx?.signal }
    try {
      let raw: JsonValue | undefined
      if (rt.stdio) raw = await this.pool.request(rt.stdio, 'tools/call', { name: tool.name, arguments: args }, opts)
      else if (rt.http) raw = await this.http.request(rt.http, 'tools/call', { name: tool.name, arguments: args }, { readOnly, ...opts })
      const scrubber = new McpSecretScrubber(rt.secrets)
      const p = mcpToolCallResultSchema.safeParse(raw)
      if (!p.success) return formatMcpToolFailure({ code: 'protocol_error', certainty: 'may_have_run', message: `Invalid MCP tools/call response: ${scrubber.message(p.error.message)}` })
      const { text: kept, truncated } = scrubber.text(extractMcpToolOutputText(p.data), MAX_OUT)
      const outputText = truncated ? `${kept}\n...[truncated]` : kept
      if (p.data.isError === true) {
        return formatMcpToolFailure({ code: 'execution_failed', certainty: 'may_have_run', message: 'MCP tool returned an error result.', ...(outputText.trim() ? { detail: wrapUntrustedPromptData(outputText) } : {}) })
      }
      const rawStruct = p.data.structuredContent
      const scrubbed = rawStruct ? scrubber.json(rawStruct, MAX_OUT) : undefined
      const fenced = scrubbed ? fenceJson(scrubbed) : undefined
      const structuredContent = isJsonObject(fenced) ? fenced : undefined
      return {
        ok: true, output: wrapUntrustedPromptData(outputText), ...(structuredContent ? { structuredContent } : {}),
        ...(truncated || (rawStruct !== undefined && !structuredContent) ? { truncated: true } : {}), durationMs: Math.max(0, this.now() - t0), certainty: 'may_have_run',
      }
    } catch (e) {
      return mapErr(e, rt.secrets, 'may_have_run')
    }
  }

  private unavailableReasonOf(enabled: boolean, signIn: McpServerSignInState, missing: ReadonlySet<string>): string | undefined {
    if (!enabled) return 'Server is disabled.'
    if (signIn === 'signed-out') return 'OAuth sign-in required.'
    return missing.size > 0 ? `Missing required secret values: ${[...missing].join(', ')}` : undefined
  }

  private signInStateOf(transport: McpServerTransportConfig, stored: McpOAuthStoredRecord | null): McpServerSignInState {
    if (transport.type === 'stdio') return 'no-sign-in'
    if (stored?.tokens) return 'signed-in'
    return transport.oauth ? 'signed-out' : 'no-sign-in'
  }

  private buildSummary(rec: McpServerRecord, materialized: ExternalMcpServer | undefined, oauthRecords: ReadonlyMap<string, McpOAuthStoredRecord | null>): McpServerSummary {
    const { id, name, enabled, eager, transport, lastStatus, lastError, lastSyncedAt } = rec
    const stored = transport.type === 'stdio' ? null : (oauthRecords.get(grantKey(name, transport.url)) ?? null)
    const signIn = this.signInStateOf(transport, stored)
    const secrets = new Set<string>()
    const missing = new Set<string>()
    if (enabled || lastError) {
      expandTransport(materialized?.transport ?? transport, this.env, secrets, missing)
      for (const tok of [stored?.tokens?.accessToken, stored?.tokens?.refreshToken]) if (tok) secrets.add(tok)
    }
    const unavailableReason = this.unavailableReasonOf(enabled, signIn, missing)
    return {
      id, name, enabled, eager, transportType: transport.type, signIn, toolCount: rec.lastToolCount, lastSyncedAt,
      targetSummary: transport.type === 'stdio' ? [transport.command, ...transport.args].join(' ') : transport.url,
      status: lastStatus === 'idle' && signIn === 'signed-out' ? 'auth_required' : lastStatus,
      ...(unavailableReason ? { unavailableReason } : {}),
      lastError: lastError ? new McpSecretScrubber(secrets).message(lastError) : lastError,
    }
  }

  private health(id: string, lastStatus: McpServerStatus, lastError: string | null, lastToolCount: number): Promise<void> {
    return this.d.repository.updateHealth(id, { lastStatus, lastError, lastToolCount, lastSyncedAt: new Date(this.now()).toISOString() }).then(() => undefined, () => undefined)
  }
}
