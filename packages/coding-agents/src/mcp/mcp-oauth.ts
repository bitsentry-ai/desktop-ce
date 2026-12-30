import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { z } from 'zod'
import { parseCredentialDestination } from '@bitsentry-ce/core/features/mcp'
import { createKeyedLock } from '@bitsentry-ce/core/shared/create-keyed-lock'
import { readBoundedResponseText } from '@bitsentry-ce/core/shared/read-bounded-response-text'
import { requireMcpDestination } from './mcp-http-client.js'

const RFC6749_CODES = [
  'invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client',
  'unsupported_grant_type', 'invalid_scope', 'access_denied', 'server_error',
  'temporarily_unavailable', 'invalid_token', 'insufficient_scope',
] as const
const RFC6749_SET = new Set<string>(RFC6749_CODES)
type OAuthErrCode =
  | (typeof RFC6749_CODES)[number]
  | 'redirect_blocked' | 'origin_mismatch' | 'discovery_failed' | 'state_mismatch'
  | 'response_too_large' | 'network_error' | 'flow_not_found' | 'unknown_error'

const CALLBACK_PATH = '/oauth/callback'
const PASTE_BACK_REDIRECT = `http://127.0.0.1${CALLBACK_PATH}`
const MAX_RESPONSE_BYTES = 256 * 1024
const DEFAULTS = { discoveryTtlMs: 10 * 60_000, requestTimeoutMs: 15_000, refreshMarginMs: 60_000, callbackTimeoutMs: 5 * 60_000 }

/** Failure of an MCP OAuth discovery, sign-in, or token refresh step. */
export class McpOAuthError extends Error {
  readonly isInvalidGrant: boolean

  constructor(readonly code: OAuthErrCode, message: string, readonly statusCode?: number, cause?: Error) {
    super(message, cause ? { cause } : undefined)
    this.name = 'McpOAuthError'
    this.isInvalidGrant = code === 'invalid_grant' && (statusCode === 400 || statusCode === 401)
  }
}

const TokensSchema = z.object({
  accessToken: z.string().min(1),
  tokenType: z.string().min(1).default('Bearer'),
  refreshToken: z.string().min(1).optional(),
  issuedAtMs: z.number().finite().positive().optional(),
  expiresAtMs: z.number().finite().positive().optional(),
  scope: z.string().optional(),
})
export const McpOAuthStoredRecordSchema = z.object({
  tokens: TokensSchema.optional(),
  client: z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1).optional(), redirectUri: z.string().min(1) }).optional(),
  issuer: z.string().min(1).optional(),
  tokenEndpoint: z.string().min(1).optional(),
  resource: z.string().min(1).optional(),
})
export type McpOAuthTokens = z.infer<typeof TokensSchema>
export type McpOAuthStoredRecord = z.infer<typeof McpOAuthStoredRecordSchema>

export interface McpOAuthServerTarget {
  serverKey: string
  serverUrl: string
  oauth?: {
    clientId?: string
    clientSecret?: string
    issuer?: string
    tokenEndpoint?: string
    authorizationEndpoint?: string
    redirectUri?: string
    scopes?: string[]
    clientName?: string
  }
}

export interface McpOAuthStore {
  load(key: string): Promise<McpOAuthStoredRecord | null>
  save(key: string, rec: McpOAuthStoredRecord): Promise<void>
  delete(key: string): Promise<void>
}

interface Discovery {
  resource: string
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
  scopesSupported: string[]
  fetchedAtMs: number
}

interface Flow {
  flowId: string
  target: McpOAuthServerTarget
  resource: string
  issuer: string
  tokenEndpoint: string
  client: { clientId: string; clientSecret?: string; redirectUri: string }
  redirectUri: string
  state: string
  verifier: string
  seq: number
  server?: Server
  timer?: ReturnType<typeof setTimeout>
  resolve?: (t: McpOAuthTokens) => void
  reject?: (e: McpOAuthError) => void
  done: boolean
}

const PrmSchema = z.object({
  resource: z.string().min(1),
  authorization_servers: z.array(z.string().min(1)).min(1),
  scopes_supported: z.array(z.string()).optional(),
})
const AsSchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.string().min(1),
  token_endpoint: z.string().min(1),
  registration_endpoint: z.string().min(1).optional(),
  scopes_supported: z.array(z.string()).optional(),
})
const TokenResSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().finite().positive().optional(),
  scope: z.string().optional(),
})
const DcrResSchema = z.object({ client_id: z.string().min(1), client_secret: z.string().min(1).optional() })
const ErrBodySchema = z.object({ error: z.string() })

const allowCode = (raw?: string): OAuthErrCode => (raw && RFC6749_SET.has(raw) ? (raw as OAuthErrCode) : 'unknown_error')
const stripSlash = (p: string): string => {
  let end = p.length
  while (end > 0 && p.charCodeAt(end - 1) === 47) end -= 1
  return p.slice(0, end)
}

function normUrl(raw: string): string {
  const u = new URL(raw)
  u.hash = ''
  u.pathname = u.pathname === '/' ? '/' : stripSlash(u.pathname)
  return u.pathname === '/' && !u.search ? u.origin : u.toString()
}

function loopbackUrl(port: number): string {
  return `http://127.0.0.1:${String(port)}${CALLBACK_PATH}`
}

function sameState(a: string | null, b: string): boolean {
  if (a === null) return false
  const lb = Buffer.from(a)
  const rb = Buffer.from(b)
  return lb.length === rb.length && timingSafeEqual(lb, rb)
}

function requireOAuthEndpoint(rawUrl: string, allowLoopback: boolean, label: string): URL {
  const parsed = parseCredentialDestination(rawUrl)
  if (!parsed.ok) throw new McpOAuthError('discovery_failed', `Invalid OAuth ${label}: ${parsed.reason}`)
  if (!allowLoopback && parsed.isLoopback) throw new McpOAuthError('origin_mismatch', `Remote MCP server cannot point OAuth ${label} at loopback`)
  return parsed.url
}

function pinOrigin(candidate: URL, expectedRaw: string | undefined, fallback: string, label: string): void {
  if (candidate.origin !== (expectedRaw ? requireMcpDestination(expectedRaw).origin : fallback)) {
    throw new McpOAuthError('origin_mismatch', `OAuth ${label} origin does not match pinned origin`)
  }
}

/** OAuth 2.1 + PKCE + PRM + DCR client for Desktop MCP servers (lazy refresh on expiry or 401). */
export class McpOAuthService {
  private readonly store: McpOAuthStore
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly cfg: typeof DEFAULTS
  private readonly withLock = createKeyedLock()
  private readonly cache = new Map<string, McpOAuthStoredRecord>()
  private readonly discCache = new Map<string, Discovery>()
  private readonly inFlight = new Map<string, Promise<Discovery>>()
  private readonly seqs = new Map<string, number>()
  private readonly flows = new Map<string, Flow>()

  constructor(o: { store: McpOAuthStore; fetchImpl?: typeof fetch; now?: () => number } & Partial<typeof DEFAULTS>) {
    this.store = o.store
    this.fetchImpl = o.fetchImpl ?? globalThis.fetch
    this.now = o.now ?? Date.now
    this.cfg = { ...DEFAULTS, ...o }
  }

  async getAccessToken(t: McpOAuthServerTarget): Promise<string | undefined> {
    const tok = (await this.loadRec(t.serverKey))?.tokens
    if (!tok) return undefined
    const ttl = tok.expiresAtMs === undefined ? undefined : tok.expiresAtMs - this.now()
    const life = tok.expiresAtMs !== undefined && tok.issuedAtMs !== undefined ? Math.max(0, tok.expiresAtMs - tok.issuedAtMs) : undefined
    const margin = life === undefined ? this.cfg.refreshMarginMs : Math.min(this.cfg.refreshMarginMs, Math.floor(life * 0.2))
    if (ttl === undefined || ttl > margin) return tok.accessToken
    if (!tok.refreshToken) return ttl <= 0 ? undefined : tok.accessToken
    try {
      return (await this.refreshToken(t, tok.accessToken))?.accessToken
    } catch (e) {
      if (e instanceof McpOAuthError && e.isInvalidGrant) return undefined
      if (ttl > 0) return tok.accessToken
      throw e
    }
  }

  async getAuthorizationHeader(t: McpOAuthServerTarget): Promise<string | undefined> {
    const a = await this.getAccessToken(t)
    return a ? `Bearer ${a}` : undefined
  }

  async handleUnauthorized(t: McpOAuthServerTarget, failedHeader?: string): Promise<string | undefined> {
    const failed = failedHeader?.startsWith('Bearer ') ? failedHeader.slice(7) : undefined
    const cur = (await this.loadRec(t.serverKey))?.tokens
    if (!cur) return undefined
    if (failed !== undefined && cur.accessToken !== failed) return `Bearer ${cur.accessToken}`
    if (!cur.refreshToken) {
      this.cache.delete(t.serverKey)
      return undefined
    }
    const next = await this.refreshToken(t, failed)
    return next ? `Bearer ${next.accessToken}` : undefined
  }

  discover(t: McpOAuthServerTarget): Promise<Discovery> {
    const k = `${t.serverKey}|${JSON.stringify([t.serverUrl, t.oauth?.issuer, t.oauth?.authorizationEndpoint, t.oauth?.tokenEndpoint, Boolean(t.oauth?.clientSecret)])}`
    const hit = this.discCache.get(k)
    if (hit && this.now() - hit.fetchedAtMs < this.cfg.discoveryTtlMs) return Promise.resolve(hit)
    const run = this.inFlight.get(k)
    if (run) return run
    const p = this.doDiscover(t).then((r) => {
      this.discCache.set(k, r)
      return r
    }).finally(() => {
      this.inFlight.delete(k)
    })
    this.inFlight.set(k, p)
    return p
  }

  async startSignIn(
    t: McpOAuthServerTarget,
    opts: { mode?: 'loopback' | 'paste-back'; scopes?: readonly string[] } = {},
  ): Promise<{ flowId: string; authorizationUrl: string; redirectUri: string; waitForCallback?: () => Promise<McpOAuthTokens>; cancel: () => Promise<void> }> {
    const mode = opts.mode ?? 'loopback'
    const disc = await this.discover(t)
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(32).toString('base64url')
    const flowId = randomUUID()
    const started = mode === 'loopback' ? await this.startLoopback(flowId) : undefined
    const redirectUri = started?.redirectUri ?? t.oauth?.redirectUri ?? PASTE_BACK_REDIRECT
    let client: { clientId: string; clientSecret?: string; redirectUri: string }
    try {
      client = await this.resolveClient(t, disc, redirectUri)
      if (client.clientSecret) pinOrigin(requireMcpDestination(disc.tokenEndpoint), t.oauth?.tokenEndpoint, requireMcpDestination(disc.issuer).origin, 'token_endpoint')
    } catch (e) {
      await this.closeServer(started?.server)
      throw e
    }
    const authUrl = new URL(disc.authorizationEndpoint)
    const scopes = opts.scopes ?? t.oauth?.scopes ?? disc.scopesSupported
    const params = {
      response_type: 'code', client_id: client.clientId, redirect_uri: redirectUri, state,
      code_challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
      code_challenge_method: 'S256', resource: disc.resource,
    }
    for (const [k, v] of Object.entries(params)) authUrl.searchParams.set(k, v)
    if (scopes.length > 0) authUrl.searchParams.set('scope', scopes.join(' '))
    const flow: Flow = { flowId, target: t, resource: disc.resource, issuer: disc.issuer, tokenEndpoint: disc.tokenEndpoint, client, redirectUri, state, verifier, seq: this.seqs.get(t.serverKey) ?? 0, server: started?.server, done: false }
    this.flows.set(flowId, flow)
    const cancel = () => this.abortFlow(flow, new McpOAuthError('access_denied', 'OAuth sign-in cancelled'))
    return {
      flowId, authorizationUrl: authUrl.toString(), redirectUri, cancel,
      ...(mode === 'loopback' ? { waitForCallback: () => this.armFlow(flow) } : {}),
    }
  }

  hasFlow(flowId: string): boolean {
    return this.flows.get(flowId)?.done === false
  }

  async completeSignIn(flowId: string, callbackUrl: string): Promise<McpOAuthTokens> {
    const out = await this.finishFlow(flowId, callbackUrl, false)
    await this.closeServer(out.server)
    return out.tokens
  }

  refreshToken(t: McpOAuthServerTarget, onlyIf?: string): Promise<McpOAuthTokens | undefined> {
    return this.withLock(t.serverKey, () => this.refreshUnlocked(t, onlyIf))
  }

  async signOut(key: string): Promise<void> {
    this.seqs.set(key, (this.seqs.get(key) ?? 0) + 1)
    this.cache.delete(key)
    for (const k of this.discCache.keys()) if (k.startsWith(`${key}|`)) this.discCache.delete(k)
    for (const f of [...this.flows.values()]) {
      if (f.target.serverKey === key) await this.abortFlow(f, new McpOAuthError('access_denied', 'Signed out during OAuth flow'))
    }
    await this.store.delete(key)
    this.seqs.set(key, (this.seqs.get(key) ?? 0) + 1)
    this.cache.delete(key)
  }

  async reset(): Promise<void> {
    this.cache.clear()
    this.discCache.clear()
    for (const f of [...this.flows.values()]) await this.abortFlow(f, new McpOAuthError('temporarily_unavailable', 'OAuth service reset'))
  }

  dispose(): Promise<void> {
    return this.reset()
  }

  private armFlow(flow: Flow): Promise<McpOAuthTokens> {
    return new Promise<McpOAuthTokens>((resolve, reject) => {
      flow.resolve = resolve
      flow.reject = reject
      flow.timer = setTimeout(() => {
        this.abortFlow(flow, new McpOAuthError('temporarily_unavailable', 'OAuth callback timed out')).catch(() => undefined)
      }, this.cfg.callbackTimeoutMs)
      flow.timer.unref?.()
    })
  }

  private async loadRec(k: string): Promise<McpOAuthStoredRecord | null> {
    const hit = this.cache.get(k)
    if (hit) return hit
    const seq = this.seqs.get(k) ?? 0
    const parsed = McpOAuthStoredRecordSchema.safeParse(await this.store.load(k))
    if (!parsed.success || (this.seqs.get(k) ?? 0) !== seq) return null
    this.cache.set(k, parsed.data)
    return parsed.data
  }

  private async persist(k: string, record: McpOAuthStoredRecord, seq: number, strict: boolean): Promise<void> {
    if ((this.seqs.get(k) ?? 0) !== seq) return
    try {
      await this.store.save(k, record)
    } catch (error) {
      if (strict) throw error
    }
    if ((this.seqs.get(k) ?? 0) === seq) this.cache.set(k, record)
  }

  private async fetchJson<T>(url: string, init: RequestInit, schema: z.ZodType<T>, errCode: OAuthErrCode): Promise<T> {
    const res = await this.fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(this.cfg.requestTimeoutMs) }).catch((e: unknown) => {
      throw new McpOAuthError('network_error', 'OAuth request failed', undefined, e instanceof Error ? e : undefined)
    })
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined)
      throw new McpOAuthError('redirect_blocked', 'OAuth redirect blocked', res.status)
    }
    const { text, truncated } = await readBoundedResponseText(res, MAX_RESPONSE_BYTES)
    if (truncated) throw new McpOAuthError('response_too_large', 'OAuth response exceeded limit')
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      raw = undefined
    }
    if (!res.ok) {
      const eb = ErrBodySchema.safeParse(raw)
      const code = eb.success ? allowCode(eb.data.error) : 'unknown_error'
      throw new McpOAuthError(code, `OAuth request failed (${code})`, res.status)
    }
    const parsed = schema.safeParse(raw)
    if (!parsed.success) throw new McpOAuthError(errCode, raw === undefined ? 'Invalid OAuth JSON' : 'Invalid OAuth payload')
    return parsed.data
  }

  private async findFirst<T>(urls: readonly string[], schema: z.ZodType<T>, match: (v: T) => boolean): Promise<T | undefined> {
    for (const u of urls) {
      try {
        const c = await this.fetchJson(u, { method: 'GET', headers: { accept: 'application/json' } }, schema, 'discovery_failed')
        if (match(c)) return c
      } catch (e) {
        if (e instanceof McpOAuthError && e.code === 'redirect_blocked') throw e
      }
    }
    return undefined
  }

  private async exchangeToken(url: string, body: URLSearchParams, fallbackRefresh?: string): Promise<McpOAuthTokens> {
    const p = await this.fetchJson(url, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() }, TokenResSchema, 'unknown_error')
    const now = this.now()
    return {
      accessToken: p.access_token,
      tokenType: p.token_type ?? 'Bearer',
      refreshToken: p.refresh_token ?? fallbackRefresh,
      issuedAtMs: now,
      expiresAtMs: p.expires_in === undefined ? undefined : now + p.expires_in * 1000,
      scope: p.scope,
    }
  }

  private async recoverInvalidGrant(key: string, seq: number, oldRefresh: string): Promise<McpOAuthTokens | undefined> {
    if ((this.seqs.get(key) ?? 0) !== seq) return undefined
    const stored = McpOAuthStoredRecordSchema.safeParse(await this.store.load(key)).data
    if ((this.seqs.get(key) ?? 0) !== seq) return undefined
    if (stored?.tokens?.refreshToken && stored.tokens.refreshToken !== oldRefresh) {
      this.cache.set(key, stored)
      return stored.tokens
    }
    this.cache.delete(key)
    await this.store.delete(key)
    return undefined
  }

  private async refreshUnlocked(t: McpOAuthServerTarget, onlyIf?: string): Promise<McpOAuthTokens | undefined> {
    const seq = this.seqs.get(t.serverKey) ?? 0
    const cur = await this.loadRec(t.serverKey)
    const tok = cur?.tokens
    if (!cur || !tok?.refreshToken) return undefined
    if (onlyIf !== undefined && tok.accessToken !== onlyIf) return tok
    const srvDest = parseCredentialDestination(t.serverUrl)
    const knownEndpoint = cur.tokenEndpoint ?? t.oauth?.tokenEndpoint
    const disc = knownEndpoint ? undefined : await this.discover(t)
    const endpoint = requireOAuthEndpoint(knownEndpoint ?? disc?.tokenEndpoint ?? '', srvDest.ok && srvDest.isLoopback, 'token_endpoint').toString()
    const resource = cur.resource ?? disc?.resource ?? normUrl(t.serverUrl)
    const client = t.oauth?.clientId ? t.oauth : cur.client
    if (client?.clientSecret) pinOrigin(requireMcpDestination(endpoint), t.oauth?.tokenEndpoint, requireMcpDestination(cur.issuer ?? t.oauth?.issuer ?? t.serverUrl).origin, 'token_endpoint')
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refreshToken, resource })
    if (client?.clientId) body.set('client_id', client.clientId)
    if (client?.clientSecret) body.set('client_secret', client.clientSecret)
    try {
      const next = await this.exchangeToken(endpoint, body, tok.refreshToken)
      if ((this.seqs.get(t.serverKey) ?? 0) !== seq) return undefined
      await this.persist(t.serverKey, { ...cur, tokens: next, tokenEndpoint: endpoint, resource }, seq, false)
      return next
    } catch (e) {
      if (e instanceof McpOAuthError && e.isInvalidGrant) return this.recoverInvalidGrant(t.serverKey, seq, tok.refreshToken)
      throw e
    }
  }

  private async finishFlow(flowId: string, callbackUrl: string, deferClose: boolean): Promise<{ tokens: McpOAuthTokens; server?: Server }> {
    const f = this.flows.get(flowId)
    if (!f || f.done) throw new McpOAuthError('flow_not_found', 'OAuth sign-in flow is no longer active')
    const retire = async () => {
      f.done = true
      this.flows.delete(flowId)
      if (f.timer) clearTimeout(f.timer)
      if (!deferClose) await this.closeServer(f.server)
    }
    const fail = async (oe: McpOAuthError, keepOpen: boolean): Promise<never> => {
      if (!keepOpen) {
        await retire()
        f.reject?.(oe)
      }
      throw oe
    }
    if ((this.seqs.get(f.target.serverKey) ?? 0) !== f.seq) await fail(new McpOAuthError('access_denied', 'OAuth invalidated by sign-out'), false)
    let u: URL
    try {
      u = new URL(callbackUrl)
    } catch {
      return fail(new McpOAuthError('invalid_request', 'Invalid OAuth callback URL'), true)
    }
    if (!sameState(u.searchParams.get('state'), f.state)) return fail(new McpOAuthError('state_mismatch', 'OAuth state mismatch'), true)
    const err = u.searchParams.get('error')
    if (err !== null) return fail(new McpOAuthError(allowCode(err), `OAuth rejected (${allowCode(err)})`), false)
    const code = u.searchParams.get('code')
    if (!code) return fail(new McpOAuthError('invalid_request', 'Missing authorization code'), !deferClose)
    await retire()
    try {
      const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: f.redirectUri, client_id: f.client.clientId, code_verifier: f.verifier, resource: f.resource })
      if (f.client.clientSecret) body.set('client_secret', f.client.clientSecret)
      const tokens = await this.exchangeToken(f.tokenEndpoint, body)
      if ((this.seqs.get(f.target.serverKey) ?? 0) !== f.seq) {
        throw new McpOAuthError('access_denied', 'OAuth invalidated by sign-out')
      }
      await this.persist(f.target.serverKey, { tokens, client: f.client, issuer: f.issuer, tokenEndpoint: f.tokenEndpoint, resource: f.resource }, f.seq, true)
      f.resolve?.(tokens)
      return { tokens, server: f.server }
    } catch (e) {
      const oe = e instanceof McpOAuthError ? e : new McpOAuthError('unknown_error', 'OAuth sign-in failed')
      f.reject?.(oe)
      throw oe
    }
  }

  private async doDiscover(t: McpOAuthServerTarget): Promise<Discovery> {
    const dest = parseCredentialDestination(t.serverUrl)
    if (!dest.ok) throw new McpOAuthError('discovery_failed', dest.reason)
    const { url: srv, isLoopback } = dest
    const resource = normUrl(srv.toString())
    const path = stripSlash(srv.pathname === '/' ? '' : srv.pathname)
    const prmUrls = path ? [`${srv.origin}/.well-known/oauth-protected-resource${path}`, `${srv.origin}/.well-known/oauth-protected-resource`] : [`${srv.origin}/.well-known/oauth-protected-resource`]
    const prm = await this.findFirst(prmUrls, PrmSchema, (c) => {
      const cr = normUrl(c.resource)
      return cr === resource || cr === srv.origin
    })
    const issuerUrl = requireOAuthEndpoint(t.oauth?.issuer ?? prm?.authorization_servers[0] ?? srv.origin, isLoopback, 'issuer')
    if (t.oauth?.clientSecret) pinOrigin(issuerUrl, t.oauth.issuer, srv.origin, 'issuer')
    const iPath = stripSlash(issuerUrl.pathname === '/' ? '' : issuerUrl.pathname)
    const normIssuer = normUrl(issuerUrl.toString())
    const asUrls = [`${issuerUrl.origin}/.well-known/oauth-authorization-server${iPath}`, `${issuerUrl.origin}/.well-known/openid-configuration${iPath}`]
    if (iPath) asUrls.push(`${issuerUrl.origin}${iPath}/.well-known/openid-configuration`)
    const asMeta = await this.findFirst(asUrls, AsSchema, (c) => normUrl(c.issuer) === normIssuer)
    const authRaw = asMeta?.authorization_endpoint ?? t.oauth?.authorizationEndpoint
    const tokRaw = asMeta?.token_endpoint ?? t.oauth?.tokenEndpoint
    if (!authRaw || !tokRaw) throw new McpOAuthError('discovery_failed', 'Unable to discover OAuth metadata')
    const tokUrl = requireOAuthEndpoint(tokRaw, isLoopback, 'token_endpoint')
    if (t.oauth?.clientSecret) pinOrigin(tokUrl, t.oauth.tokenEndpoint, issuerUrl.origin, 'token_endpoint')
    const registrationEndpoint = asMeta?.registration_endpoint ? requireOAuthEndpoint(asMeta.registration_endpoint, isLoopback, 'registration_endpoint').toString() : undefined
    return {
      resource: prm ? normUrl(prm.resource) : resource,
      issuer: asMeta ? normUrl(asMeta.issuer) : issuerUrl.toString(),
      authorizationEndpoint: requireOAuthEndpoint(authRaw, isLoopback, 'authorization_endpoint').toString(),
      tokenEndpoint: tokUrl.toString(),
      registrationEndpoint,
      scopesSupported: prm?.scopes_supported ?? asMeta?.scopes_supported ?? [],
      fetchedAtMs: this.now(),
    }
  }

  private async resolveClient(t: McpOAuthServerTarget, disc: Discovery, redirectUri: string): Promise<{ clientId: string; clientSecret?: string; redirectUri: string }> {
    if (t.oauth?.clientId) return { clientId: t.oauth.clientId, clientSecret: t.oauth.clientSecret, redirectUri }
    const seq = this.seqs.get(t.serverKey) ?? 0
    const stored = await this.loadRec(t.serverKey)
    if (stored?.client?.redirectUri === redirectUri && stored.issuer === disc.issuer) return stored.client
    if (!disc.registrationEndpoint) throw new McpOAuthError('invalid_client', 'OAuth requires clientId or registration_endpoint')
    const p = await this.fetchJson(
      disc.registrationEndpoint,
      { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ client_name: t.oauth?.clientName ?? 'BitSentry Desktop', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) },
      DcrResSchema,
      'invalid_client',
    )
    const reg = { clientId: p.client_id, clientSecret: p.client_secret, redirectUri }
    await this.persist(t.serverKey, { ...stored, client: reg, issuer: disc.issuer }, seq, false)
    return reg
  }

  private async startLoopback(flowId: string): Promise<{ server: Server; redirectUri: string }> {
    const server = createServer((req, res) => {
      this.onCallback(flowId, req, res).catch(() => undefined)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      await this.closeServer(server)
      throw new McpOAuthError('network_error', 'Failed to bind loopback server')
    }
    return { server, redirectUri: loopbackUrl(addr.port) }
  }

  private async onCallback(flowId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = new URL(req.url ?? '/', loopbackUrl(80))
    if (u.pathname !== CALLBACK_PATH) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    const srv = this.flows.get(flowId)?.server
    const ok = await this.finishFlow(flowId, u.toString(), true).then(() => true, () => false)
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<h1>Authorization ${ok ? 'complete' : 'failed'}</h1>`, () => {
      if (!this.hasFlow(flowId)) this.closeServer(srv).catch(() => undefined)
    })
  }

  private async abortFlow(f: Flow, err: McpOAuthError): Promise<void> {
    if (f.done) return
    f.done = true
    this.flows.delete(f.flowId)
    if (f.timer) clearTimeout(f.timer)
    await this.closeServer(f.server)
    f.reject?.(err)
  }

  private closeServer(s?: Server): Promise<void> {
    if (!s?.listening) return Promise.resolve()
    return new Promise<void>((r) => {
      s.close(() => r())
      s.closeAllConnections?.()
    })
  }
}
