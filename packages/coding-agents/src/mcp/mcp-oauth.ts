import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { z } from 'zod'
import { createKeyedLock } from '@bitsentry-ce/core/shared/create-keyed-lock'
import { readBoundedResponseText } from '@bitsentry-ce/core/shared/read-bounded-response-text'
import { requireMcpDestination } from './mcp-http-client.js'

type OAuthErrCode = 'invalid_request' | 'invalid_client' | 'invalid_grant' | 'unauthorized_client' | 'unsupported_grant_type' | 'invalid_scope' | 'access_denied' | 'server_error' | 'temporarily_unavailable' | 'invalid_token' | 'insufficient_scope' | 'redirect_blocked' | 'origin_mismatch' | 'discovery_failed' | 'state_mismatch' | 'response_too_large' | 'network_error' | 'flow_not_found' | 'unknown_error'
const RFC6749_CODES = new Set<string>(['invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope', 'access_denied', 'server_error', 'temporarily_unavailable', 'invalid_token', 'insufficient_scope'])
const CALLBACK_PATH = '/oauth/callback'; const MAX_RESPONSE_LENGTH = 256 * 1024
export class McpOAuthError extends Error {
  readonly isInvalidGrant: boolean
  constructor(readonly code: OAuthErrCode, message: string, readonly statusCode?: number, cause?: Error) { super(message, cause ? { cause } : undefined); this.name = 'McpOAuthError'; this.isInvalidGrant = code === 'invalid_grant' && (statusCode === 400 || statusCode === 401) }
}
const TokensSchema = z.object({ accessToken: z.string().min(1), tokenType: z.string().min(1).default('Bearer'), refreshToken: z.string().min(1).optional(), expiresAtMs: z.number().finite().positive().optional(), scope: z.string().optional() })
export const McpOAuthStoredRecordSchema = z.object({ tokens: TokensSchema.optional(), client: z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1).optional(), redirectUri: z.string().min(1) }).optional(), issuer: z.string().min(1).optional(), tokenEndpoint: z.string().min(1).optional(), resource: z.string().min(1).optional() })
export type McpOAuthTokens = z.infer<typeof TokensSchema>
export type McpOAuthStoredRecord = z.infer<typeof McpOAuthStoredRecordSchema>
export interface McpOAuthServerTarget { serverKey: string; serverUrl: string; oauth?: { clientId?: string; clientSecret?: string; issuer?: string; tokenEndpoint?: string; authorizationEndpoint?: string; redirectUri?: string; scopes?: string[]; clientName?: string } }
export interface McpOAuthStore { load(key: string): Promise<McpOAuthStoredRecord | null>; save(key: string, rec: McpOAuthStoredRecord): Promise<void>; delete(key: string): Promise<void> }
interface Discovery { resource: string; issuer: string; authorizationEndpoint: string; tokenEndpoint: string; registrationEndpoint?: string; scopesSupported: string[]; fetchedAtMs: number }
interface Flow { flowId: string; target: McpOAuthServerTarget; resource: string; issuer: string; tokenEndpoint: string; client: { clientId: string; clientSecret?: string; redirectUri: string }; redirectUri: string; state: string; verifier: string; seq: number; server?: Server; timer?: ReturnType<typeof setTimeout>; resolve?: (t: McpOAuthTokens) => void; reject?: (e: McpOAuthError) => void; done: boolean }
const PrmSchema = z.object({ resource: z.string().min(1), authorization_servers: z.array(z.string().min(1)).min(1), scopes_supported: z.array(z.string()).optional() })
const AsSchema = z.object({ issuer: z.string().min(1), authorization_endpoint: z.string().min(1), token_endpoint: z.string().min(1), registration_endpoint: z.string().min(1).optional(), scopes_supported: z.array(z.string()).optional() })
const TokenResSchema = z.object({ access_token: z.string().min(1), token_type: z.string().optional(), refresh_token: z.string().min(1).optional(), expires_in: z.number().finite().positive().optional(), scope: z.string().optional() })
const DcrResSchema = z.object({ client_id: z.string().min(1), client_secret: z.string().min(1).optional() })
const ErrBodySchema = z.object({ error: z.string() })
const allowCode = (raw?: string): OAuthErrCode => raw && RFC6749_CODES.has(raw) ? raw as OAuthErrCode : 'unknown_error'
const stripSlash = (p: string): string => { let e = p.length; while (e > 0 && p[e - 1] === '/') { e -= 1 } return p.slice(0, e) }
const normUrl = (raw: string): string => { const u = new URL(raw); u.hash = ''; u.pathname = u.pathname === '/' ? '/' : stripSlash(u.pathname); return u.pathname === '/' && !u.search ? u.origin : u.toString() }
const loopbackUrl = (port: number): string => { const u = new URL('http://localhost'); u.hostname = '127.0.0.1'; u.port = String(port); u.pathname = CALLBACK_PATH; return u.toString() }
const sameState = (a: string | null, b: string): boolean => { if (a === null) { return false } const lb = Buffer.from(a); const rb = Buffer.from(b); return lb.length === rb.length && timingSafeEqual(lb, rb) }
const pinTokenEndpoint = (endpoint: string, issuer: string, t: McpOAuthServerTarget): void => { pinOrigin(requireMcpDestination(endpoint), t.oauth?.tokenEndpoint, requireMcpDestination(issuer).origin, 'token_endpoint') }
const pinOrigin = (candidate: URL, expectedRaw: string | undefined, fallback: string, label: string): void => { if (candidate.origin !== (expectedRaw ? requireMcpDestination(expectedRaw).origin : fallback)) { throw new McpOAuthError('origin_mismatch', `OAuth ${label} origin does not match pinned origin`) } }
const extractHint = (www: string | undefined, origin: string): string | undefined => { const idx = www?.toLowerCase().indexOf('resource_metadata=') ?? -1; if (!www || idx === -1) { return undefined } const rest = www.slice(idx + 18).trimStart(); const raw = rest.startsWith('"') ? rest.slice(1, rest.indexOf('"', 1)) : rest.split(/[\s,]/)[0]; if (!raw) { return undefined } try { const u = requireMcpDestination(raw); return u.origin === origin ? u.toString() : undefined } catch { return undefined } }
export class McpOAuthService {
  private readonly store: McpOAuthStore; private readonly fetchImpl: typeof fetch; private readonly now: () => number; private readonly ttlMs: number; private readonly timeoutMs: number; private readonly marginMs: number; private readonly cbTimeoutMs: number
  private readonly withLock = createKeyedLock(); private readonly cache = new Map<string, { record: McpOAuthStoredRecord; unsaved: boolean }>(); private readonly discCache = new Map<string, Discovery>(); private readonly inFlight = new Map<string, Promise<Discovery>>(); private readonly timers = new Map<string, ReturnType<typeof setTimeout>>(); private readonly seqs = new Map<string, number>(); private readonly flows = new Map<string, Flow>(); private disposed = false
  constructor(o: { store: McpOAuthStore; fetchImpl?: typeof fetch; now?: () => number; discoveryTtlMs?: number; requestTimeoutMs?: number; refreshMarginMs?: number; callbackTimeoutMs?: number }) { this.store = o.store; this.fetchImpl = o.fetchImpl ?? globalThis.fetch; this.now = o.now ?? (() => Date.now()); this.ttlMs = o.discoveryTtlMs ?? 10 * 60_000; this.timeoutMs = o.requestTimeoutMs ?? 15_000; this.marginMs = o.refreshMarginMs ?? 5 * 60_000; this.cbTimeoutMs = o.callbackTimeoutMs ?? 5 * 60_000 }
  async getAccessToken(t: McpOAuthServerTarget): Promise<string | undefined> {
    const tok = (await this.loadRec(t.serverKey))?.tokens; if (!tok) { return undefined } const ttl = tok.expiresAtMs === undefined ? undefined : tok.expiresAtMs - this.now(); if (ttl === undefined || ttl > this.effectiveMargin(ttl)) { return tok.accessToken } if (!tok.refreshToken) { return ttl <= 0 ? undefined : tok.accessToken }
    try { return (await this.refreshToken(t))?.accessToken } catch (e) { if (e instanceof McpOAuthError && e.isInvalidGrant) { return undefined } if (ttl > 0) { return tok.accessToken } throw e }
  }
  async getAuthorizationHeader(t: McpOAuthServerTarget): Promise<string | undefined> { const a = await this.getAccessToken(t); return a ? `Bearer ${a}` : undefined }
  async handleUnauthorized(t: McpOAuthServerTarget, failedHeader?: string): Promise<string | undefined> {
    const failed = failedHeader?.startsWith('Bearer ') ? failedHeader.slice(7) : undefined; const cur = (await this.loadRec(t.serverKey))?.tokens; if (!cur) { return undefined } if (failed !== undefined && cur.accessToken !== failed) { return `Bearer ${cur.accessToken}` } if (!cur.refreshToken) { this.cache.delete(t.serverKey); return undefined }
    const next = await this.refreshToken(t, failed); return next ? `Bearer ${next.accessToken}` : undefined
  }
  discover(t: McpOAuthServerTarget, opts: { wwwAuthenticate?: string; forceRefresh?: boolean } = {}): Promise<Discovery> {
    const k = `${t.serverKey}|${JSON.stringify([t.serverUrl, t.oauth?.issuer, t.oauth?.authorizationEndpoint, t.oauth?.tokenEndpoint, Boolean(t.oauth?.clientSecret)])}`; const hit = opts.forceRefresh ? undefined : this.discCache.get(k); if (hit && this.now() - hit.fetchedAtMs < this.ttlMs) { return Promise.resolve(hit) } const run = this.inFlight.get(k); if (run) { return run }
    const p = this.doDiscover(t, opts.wwwAuthenticate).then((r) => { this.discCache.set(k, r); return r }).finally(() => { this.inFlight.delete(k) }); this.inFlight.set(k, p); return p
  }
  private armFlow(flow: Flow): Promise<McpOAuthTokens> {
    return new Promise<McpOAuthTokens>((resolve, reject) => { flow.resolve = resolve; flow.reject = reject; flow.timer = setTimeout(() => { this.abortFlow(flow, new McpOAuthError('temporarily_unavailable', 'OAuth callback timed out')).catch(() => undefined) }, this.cbTimeoutMs); flow.timer.unref?.() })
  }
  async startSignIn(t: McpOAuthServerTarget, opts: { mode?: 'loopback' | 'paste-back'; scopes?: readonly string[] } = {}): Promise<{ flowId: string; authorizationUrl: string; redirectUri: string; waitForCallback?: () => Promise<McpOAuthTokens>; cancel: () => Promise<void> }> {
    const mode = opts.mode ?? 'loopback'; const disc = await this.discover(t); const verifier = randomBytes(32).toString('base64url'); const state = randomBytes(32).toString('base64url'); const flowId = randomUUID()
    const started = mode === 'loopback' ? await this.startLoopback(flowId) : undefined; const redirectUri = started?.redirectUri ?? t.oauth?.redirectUri ?? loopbackUrl(0); const client = await this.resolveClient(t, disc, redirectUri).then((c) => { if (c.clientSecret) { pinTokenEndpoint(disc.tokenEndpoint, disc.issuer, t) } return c }).catch(async (e: unknown) => { await this.closeServer(started?.server); throw e }); const authUrl = new URL(disc.authorizationEndpoint)
    for (const [k, v] of [['response_type', 'code'], ['client_id', client.clientId], ['redirect_uri', redirectUri], ['state', state], ['code_challenge', createHash('sha256').update(verifier, 'ascii').digest('base64url')], ['code_challenge_method', 'S256'], ['resource', disc.resource]] as const) { authUrl.searchParams.set(k, v) }
    const scopes = opts.scopes ?? t.oauth?.scopes ?? disc.scopesSupported; if (scopes.length > 0) { authUrl.searchParams.set('scope', scopes.join(' ')) }
    const flow: Flow = { flowId, target: t, resource: disc.resource, issuer: disc.issuer, tokenEndpoint: disc.tokenEndpoint, client, redirectUri, state, verifier, seq: this.seqs.get(t.serverKey) ?? 0, server: started?.server, done: false }
    this.flows.set(flowId, flow); const cancel = (): Promise<void> => this.abortFlow(flow, new McpOAuthError('access_denied', 'OAuth sign-in cancelled'))
    return mode === 'paste-back' ? { flowId, authorizationUrl: authUrl.toString(), redirectUri, cancel } : { flowId, authorizationUrl: authUrl.toString(), redirectUri, waitForCallback: () => this.armFlow(flow), cancel }
  }
  hasFlow(flowId: string): boolean { const f = this.flows.get(flowId); return f !== undefined && !f.done }
  async completeSignIn(flowId: string, callbackUrl: string): Promise<McpOAuthTokens> { const out = await this.finishFlow(flowId, callbackUrl, false); await this.closeServer(out.server); return out.tokens }
  refreshToken(t: McpOAuthServerTarget, onlyIf?: string): Promise<McpOAuthTokens | undefined> { return this.withLock(t.serverKey, () => this.refreshUnlocked(t, onlyIf)) }
  async signOut(key: string): Promise<void> { this.seqs.set(key, (this.seqs.get(key) ?? 0) + 1); this.clearTimer(key); this.cache.delete(key); for (const k of this.discCache.keys()) { if (k.startsWith(`${key}|`)) { this.discCache.delete(k) } } for (const f of [...this.flows.values()]) { if (f.target.serverKey === key) { await this.abortFlow(f, new McpOAuthError('access_denied', 'Signed out during OAuth flow')) } } await this.store.delete(key) }
  async reset(): Promise<void> { for (const t of this.timers.values()) { clearTimeout(t) } this.timers.clear(); this.cache.clear(); this.discCache.clear(); for (const f of [...this.flows.values()]) { await this.abortFlow(f, new McpOAuthError('temporarily_unavailable', 'OAuth service reset')) } }
  async dispose(): Promise<void> { this.disposed = true; await this.reset() }
  private clearTimer(k: string): void { const t = this.timers.get(k); if (t) { clearTimeout(t) } this.timers.delete(k) }
  private effectiveMargin(ttl: number): number { return Math.min(this.marginMs, Math.max(5_000, Math.floor(ttl * 0.2))) }
  private schedule(t: McpOAuthServerTarget, tok: McpOAuthTokens): void {
    this.clearTimer(t.serverKey); if (this.disposed || !tok.refreshToken || !tok.expiresAtMs) { return }
    const ttl = tok.expiresAtMs - this.now(); if (ttl <= 0) { return }
    const timer = setTimeout(() => { this.timers.delete(t.serverKey); if (!this.disposed) { this.refreshToken(t).catch(() => undefined) } }, Math.max(5_000, ttl - this.effectiveMargin(ttl))); timer.unref?.(); this.timers.set(t.serverKey, timer)
  }
  private async loadRec(k: string): Promise<McpOAuthStoredRecord | null> { const hit = this.cache.get(k); if (hit) { return hit.record } const p = McpOAuthStoredRecordSchema.safeParse(await this.store.load(k)); if (!p.success) { return null } this.cache.set(k, { record: p.data, unsaved: false }); return p.data }
  private async persist(k: string, record: McpOAuthStoredRecord, seq: number): Promise<void> { if ((this.seqs.get(k) ?? 0) !== seq) { return } try { await this.store.save(k, record); if ((this.seqs.get(k) ?? 0) === seq) { this.cache.set(k, { record, unsaved: false }) } } catch { if ((this.seqs.get(k) ?? 0) === seq) { this.cache.set(k, { record, unsaved: true }) } } }
  private async fetchJson<T>(url: string, init: RequestInit, schema: z.ZodType<T>, errCode: OAuthErrCode): Promise<T> {
    const res = await this.fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) }).catch((e: unknown) => { throw new McpOAuthError('network_error', 'OAuth request failed', undefined, e instanceof Error ? e : undefined) })
    if (res.status >= 300 && res.status < 400) { await res.body?.cancel().catch(() => undefined); throw new McpOAuthError('redirect_blocked', 'OAuth redirect blocked', res.status) }
    const { text, truncated } = await readBoundedResponseText(res, MAX_RESPONSE_LENGTH); if (truncated) { throw new McpOAuthError('response_too_large', 'OAuth response exceeded limit') }
    if (!res.ok) { let c: OAuthErrCode = 'unknown_error'; try { const eb = ErrBodySchema.safeParse(JSON.parse(text)); if (eb.success) { c = allowCode(eb.data.error) } } catch { c = 'unknown_error' } throw new McpOAuthError(c, `OAuth request failed (${c})`, res.status) }
    let raw: unknown; try { raw = JSON.parse(text) } catch (e) { throw new McpOAuthError(errCode, 'Invalid OAuth JSON', undefined, e instanceof Error ? e : undefined) }
    const p = schema.safeParse(raw); if (!p.success) { throw new McpOAuthError(errCode, 'Invalid OAuth payload') } return p.data
  }
  private async findFirst<T>(urls: readonly string[], schema: z.ZodType<T>, match: (v: T) => boolean): Promise<T | undefined> { for (const u of urls) { try { const c = await this.fetchJson(u, { method: 'GET', headers: { accept: 'application/json' } }, schema, 'discovery_failed'); if (match(c)) { return c } } catch (e) { if (e instanceof McpOAuthError && e.code === 'redirect_blocked') { throw e } } } return undefined }
  private async exchangeToken(url: string, body: URLSearchParams, fallbackRefresh?: string): Promise<McpOAuthTokens> {
    const p = await this.fetchJson(url, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() }, TokenResSchema, 'unknown_error')
    return { accessToken: p.access_token, tokenType: p.token_type ?? 'Bearer', refreshToken: p.refresh_token ?? fallbackRefresh, expiresAtMs: p.expires_in === undefined ? undefined : this.now() + p.expires_in * 1000, scope: p.scope }
  }
  private async refreshUnlocked(t: McpOAuthServerTarget, onlyIf?: string): Promise<McpOAuthTokens | undefined> {
    const seq = this.seqs.get(t.serverKey) ?? 0; const cur = await this.loadRec(t.serverKey); const tok = cur?.tokens; if (!tok?.refreshToken) { return undefined } if (onlyIf !== undefined && tok.accessToken !== onlyIf) { return tok }
    const disc = cur?.tokenEndpoint ?? t.oauth?.tokenEndpoint ? undefined : await this.discover(t); const endpoint = requireMcpDestination(cur?.tokenEndpoint ?? t.oauth?.tokenEndpoint ?? disc?.tokenEndpoint ?? ''); const resource = cur?.resource ?? disc?.resource ?? normUrl(t.serverUrl)
    const client = t.oauth?.clientId ? t.oauth : cur?.client; if (client?.clientSecret) { pinTokenEndpoint(endpoint.toString(), cur?.issuer ?? t.oauth?.issuer ?? t.serverUrl, t) }
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refreshToken, resource }); if (client?.clientId) { body.set('client_id', client.clientId) } if (client?.clientSecret) { body.set('client_secret', client.clientSecret) }
    try { const next = await this.exchangeToken(endpoint.toString(), body, tok.refreshToken); if ((this.seqs.get(t.serverKey) ?? 0) !== seq) { return undefined } await this.persist(t.serverKey, { ...cur, tokens: next, tokenEndpoint: endpoint.toString(), resource }, seq); this.schedule(t, next); return next }
    catch (e) { if (e instanceof McpOAuthError && e.isInvalidGrant && (this.seqs.get(t.serverKey) ?? 0) === seq) { this.clearTimer(t.serverKey); this.cache.delete(t.serverKey); await this.store.delete(t.serverKey) } throw e }
  }
  private async finishFlow(flowId: string, callbackUrl: string, deferClose: boolean): Promise<{ tokens: McpOAuthTokens; server?: Server }> {
    const f = this.flows.get(flowId); if (!f || f.done) { throw new McpOAuthError('flow_not_found', 'OAuth sign-in flow is no longer active') }
    const retire = async (): Promise<void> => { f.done = true; this.flows.delete(flowId); if (f.timer) { clearTimeout(f.timer); f.timer = undefined } if (!deferClose) { await this.closeServer(f.server) } }
    const fail = async (oe: McpOAuthError, keepOpen: boolean): Promise<never> => { if (!keepOpen) { await retire(); f.reject?.(oe) } throw oe }
    if ((this.seqs.get(f.target.serverKey) ?? 0) !== f.seq) { await fail(new McpOAuthError('access_denied', 'OAuth invalidated by sign-out'), false) }
    let u: URL; try { u = new URL(callbackUrl) } catch { return fail(new McpOAuthError('invalid_request', 'Invalid OAuth callback URL'), true) }
    if (!sameState(u.searchParams.get('state'), f.state)) { return fail(new McpOAuthError('state_mismatch', 'OAuth state mismatch'), true) }
    const err = u.searchParams.get('error'); if (err !== null) { const c = allowCode(err); return fail(new McpOAuthError(c, `OAuth rejected (${c})`), false) }
    const code = u.searchParams.get('code'); if (!code) { return fail(new McpOAuthError('invalid_request', 'Missing authorization code'), !deferClose) }
    await retire()
    try {
      const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: f.redirectUri, client_id: f.client.clientId, code_verifier: f.verifier, resource: f.resource }); if (f.client.clientSecret) { body.set('client_secret', f.client.clientSecret) }
      const tokens = await this.exchangeToken(f.tokenEndpoint, body); await this.persist(f.target.serverKey, { tokens, client: f.client, issuer: f.issuer, tokenEndpoint: f.tokenEndpoint, resource: f.resource }, f.seq); this.schedule(f.target, tokens); f.resolve?.(tokens); return { tokens, server: f.server }
    } catch (e) { const oe = e instanceof McpOAuthError ? e : new McpOAuthError('unknown_error', 'OAuth sign-in failed'); f.reject?.(oe); throw oe }
  }
  private async doDiscover(t: McpOAuthServerTarget, www?: string): Promise<Discovery> {
    const srv = requireMcpDestination(t.serverUrl); const resource = normUrl(srv.toString()); const path = stripSlash(srv.pathname === '/' ? '' : srv.pathname)
    const prm = await this.findFirst([extractHint(www, srv.origin), path ? `${srv.origin}/.well-known/oauth-protected-resource${path}` : undefined, `${srv.origin}/.well-known/oauth-protected-resource`].filter((x): x is string => x !== undefined), PrmSchema, (c) => { const cr = normUrl(c.resource); return cr === resource || cr === srv.origin })
    const issuerUrl = requireMcpDestination(t.oauth?.issuer ?? prm?.authorization_servers[0] ?? srv.origin); if (t.oauth?.clientSecret) { pinOrigin(issuerUrl, t.oauth.issuer, srv.origin, 'issuer') }
    const iPath = stripSlash(issuerUrl.pathname === '/' ? '' : issuerUrl.pathname); const normIssuer = normUrl(issuerUrl.toString())
    const asUrls = iPath ? [`${issuerUrl.origin}/.well-known/oauth-authorization-server${iPath}`, `${issuerUrl.origin}/.well-known/openid-configuration${iPath}`, `${issuerUrl.origin}${iPath}/.well-known/openid-configuration`] : [`${issuerUrl.origin}/.well-known/oauth-authorization-server`, `${issuerUrl.origin}/.well-known/openid-configuration`]
    const asMeta = await this.findFirst(asUrls, AsSchema, (c) => normUrl(c.issuer) === normIssuer); const authRaw = asMeta?.authorization_endpoint ?? t.oauth?.authorizationEndpoint; const tokRaw = asMeta?.token_endpoint ?? t.oauth?.tokenEndpoint; if (!authRaw || !tokRaw) { throw new McpOAuthError('discovery_failed', 'Unable to discover OAuth metadata') }
    const tokUrl = requireMcpDestination(tokRaw); if (t.oauth?.clientSecret) { pinOrigin(tokUrl, t.oauth.tokenEndpoint, issuerUrl.origin, 'token_endpoint') }
    return { resource: prm ? normUrl(prm.resource) : resource, issuer: asMeta ? normUrl(asMeta.issuer) : issuerUrl.toString(), authorizationEndpoint: requireMcpDestination(authRaw).toString(), tokenEndpoint: tokUrl.toString(), registrationEndpoint: asMeta?.registration_endpoint ? requireMcpDestination(asMeta.registration_endpoint).toString() : undefined, scopesSupported: prm?.scopes_supported ?? asMeta?.scopes_supported ?? [], fetchedAtMs: this.now() }
  }
  private async resolveClient(t: McpOAuthServerTarget, disc: Discovery, redirectUri: string): Promise<{ clientId: string; clientSecret?: string; redirectUri: string }> {
    if (t.oauth?.clientId) { return { clientId: t.oauth.clientId, clientSecret: t.oauth.clientSecret, redirectUri } } const stored = await this.loadRec(t.serverKey); if (stored?.client?.redirectUri === redirectUri && stored.issuer === disc.issuer) { return stored.client } if (!disc.registrationEndpoint) { throw new McpOAuthError('invalid_client', 'OAuth requires clientId or registration_endpoint') }
    const p = await this.fetchJson(disc.registrationEndpoint, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ client_name: t.oauth?.clientName ?? 'BitSentry Desktop', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) }, DcrResSchema, 'invalid_client')
    const reg = { clientId: p.client_id, clientSecret: p.client_secret, redirectUri }; await this.persist(t.serverKey, { ...stored, client: reg, issuer: disc.issuer }, this.seqs.get(t.serverKey) ?? 0); return reg
  }
  private async startLoopback(flowId: string): Promise<{ server: Server; redirectUri: string }> {
    const server = createServer((req, res) => { this.onCallback(flowId, req, res).catch(() => undefined) }); await new Promise<void>((resolve, reject) => { server.once('error', reject); server.once('listening', () => { server.off('error', reject); resolve() }); server.listen(0, '127.0.0.1') })
    const addr = server.address(); if (!addr || typeof addr === 'string') { await this.closeServer(server); throw new McpOAuthError('network_error', 'Failed to bind loopback server') } return { server, redirectUri: loopbackUrl(addr.port) }
  }
  private async onCallback(flowId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = new URL(req.url ?? '/', loopbackUrl(80)); if (u.pathname !== CALLBACK_PATH) { res.writeHead(404); res.end('Not found'); return } const srv = this.flows.get(flowId)?.server
    const ok = await this.finishFlow(flowId, u.toString(), true).then(() => true, () => false)
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<h1>Authorization ${ok ? 'complete' : 'failed'}</h1>`, () => { if (!this.hasFlow(flowId)) { this.closeServer(srv).catch(() => undefined) } })
  }
  private async abortFlow(f: Flow, err: McpOAuthError): Promise<void> { if (f.done) { return } f.done = true; this.flows.delete(f.flowId); if (f.timer) { clearTimeout(f.timer) } await this.closeServer(f.server); f.reject?.(err) }
  private closeServer(s?: Server): Promise<void> { return s?.listening ? new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections?.() }) : Promise.resolve() }
}
