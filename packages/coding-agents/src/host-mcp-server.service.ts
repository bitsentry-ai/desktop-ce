import type { JsonObject, JsonValue } from './json.types.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { hash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { HOST_MCP_SHIM_FILE_NAME, HOST_MCP_SHIM_SOURCE } from './host-mcp-shim-source.js'
import { callHostTool, hostToolCatalogFor, type HostToolCatalog } from './host-tool-core.js'
import { scopeOptionsFor, type RunbookOnlyScopeOptions } from './runbook-only-scope.js'
import { codingAgentsLogger as log } from './logger.js'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { type HostToolContext } from '@bitsentry-ce/core/features/agent-runtime'

const HOST_MCP_PATH = '/mcp'
const SERVER_INFO = { name: 'bitsentry-host-tools', version: '1.0.0' } as const
const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000
const DEFAULT_SESSION_SWEEP_INTERVAL_MS = 60 * 1000
const ALIVE_UPDATE_INTERVAL_MS = 1_000
const HTTP_KEEP_ALIVE_TIMEOUT_MS = 45_000
const HTTP_HEADERS_TIMEOUT_MS = 46_000
const MAX_MCP_REQUEST_BODY_BYTES = 1024 * 1024
const MAX_POOLED_SERVERS_PER_PROFILE = 16
export const BODY_TOO_LARGE = 'MCP request body exceeds the 1 MiB limit'
export const HOST_MCP_SERVER_NAME = 'bitsentry'

export interface HostMcpEndpoint {
  url: string
  token: string
  contextId: string
  command: string
  args: string[]
  env: Record<string, string>
  agentSessionId: string
  toolNames?: readonly string[]
  scopeOptions?: RunbookOnlyScopeOptions
  /** Serves this session under a reused CLI server's own MCP identity until the returned function runs. */
  bindIdentity: (identity: HostMcpIdentity) => () => void
}

export interface HostMcpIdentity {
  token: string
  contextId: string
}

interface DualClockTimestamp {
  wallMs: number
  monotonicMs: number
}

interface HostMcpSession {
  tokenKey: string
  tokenDigest: Buffer
  parentTokenKey?: string
  contextId: string
  context: HostToolContext
  catalog: HostToolCatalog
  lastAlive: DualClockTimestamp
  ttlMs: number
  activeRequests: number
}

interface RequestStore {
  session: HostMcpSession
  server?: McpServer
}

const captureClock = (): DualClockTimestamp => ({ wallMs: Date.now(), monotonicMs: performance.now() })
const idleElapsedMs = (now: DualClockTimestamp, since: DualClockTimestamp): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs)
const isSessionExpired = (session: HostMcpSession, now: DualClockTimestamp): boolean =>
  session.activeRequests === 0 && idleElapsedMs(now, session.lastAlive) >= session.ttlMs
const hashToken = (token: string): Buffer => hash('sha256', token, 'buffer')

function touchSessionAlive(session: HostMcpSession, now: DualClockTimestamp): void {
  if (idleElapsedMs(now, session.lastAlive) < Math.min(ALIVE_UPDATE_INTERVAL_MS, session.ttlMs / 4)) return
  session.lastAlive.wallMs = now.wallMs
  session.lastAlive.monotonicMs = now.monotonicMs
}

export function sendJson(
  response: ServerResponse,
  statusCode: number,
  payload: JsonObject,
  extraHeaders?: Record<string, string>,
): void {
  if (response.headersSent) {
    response.destroy()
    return
  }
  response.writeHead(statusCode, { 'content-type': 'application/json', ...extraHeaders })
  response.end(JSON.stringify(payload))
}

export function readBearerToken(authorization: string | undefined): string | undefined {
  return authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined
}

export function readMcpRequestBody(request: IncomingMessage): Promise<JsonValue | undefined> {
  if (request.method !== 'POST') return Promise.resolve(undefined)
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let byteLength = 0
    request.on('data', (chunk: Buffer) => {
      byteLength += chunk.length
      if (byteLength <= MAX_MCP_REQUEST_BODY_BYTES) {
        chunks.push(chunk)
        return
      }
      request.pause()
      reject(new Error(BODY_TOO_LARGE))
    })
    request.once('end', () => {
      const body = (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)).toString('utf8')
      try {
        resolve(body.length === 0 ? undefined : (JSON.parse(body) as JsonValue))
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Invalid MCP request'))
      }
    })
    request.once('error', reject)
    request.once('close', () => {
      if (!request.readableEnded) reject(new Error('MCP request ended before its body was complete'))
    })
  })
}

export class HostMcpServerService {
  private readonly sessions = new Map<string, HostMcpSession>()
  private readonly serverPools = new Map<string, McpServer[]>()
  private readonly requestStorage = new AsyncLocalStorage<RequestStore>()
  private httpServer: Server | undefined
  private baseUrl: string | undefined
  private shimDirectory: string | undefined
  private shimPath: string | undefined
  private shimPromise: Promise<string> | undefined
  private sessionSweepTimer: ReturnType<typeof setInterval> | undefined
  private startPromise: Promise<void> | undefined
  private readonly mcpHandler = createMcpHandler(() => {
    const store = this.requestStorage.getStore()
    if (store === undefined) throw new Error('MCP request did not include an authenticated host session.')
    const server = this.acquirePooledServer(store.session.catalog)
    store.server = server
    return server
  }, {
    legacy: 'reject',
    onerror: (error) => log.warn('[host-mcp] stateless request failed', { reason: error.message }),
  })
  private readonly nodeMcpHandler: ReturnType<typeof toNodeHandler>

  constructor(
    private readonly sessionSweepIntervalMs = DEFAULT_SESSION_SWEEP_INTERVAL_MS,
    decorateNodeMcpHandler?: (real: ReturnType<typeof toNodeHandler>) => ReturnType<typeof toNodeHandler>,
  ) {
    const real = toNodeHandler(this.mcpHandler, {
      onerror: (error) => log.warn('[host-mcp] node transport failed', { reason: error.message }),
    })
    this.nodeMcpHandler = decorateNodeMcpHandler === undefined ? real : decorateNodeMcpHandler(real)
  }

  private createPooledServer(catalog: HostToolCatalog): McpServer {
    const server = new McpServer(SERVER_INFO)
    for (const { name, description, schemaWithContextId } of catalog.tools.values()) {
      server.registerTool(name, { description, inputSchema: schemaWithContextId }, async (args) => {
        const store = this.requestStorage.getStore()
        if (store === undefined) throw new Error('Host MCP tool invoked outside an authenticated request context.')
        return await callHostTool(store.session.context, store.session.contextId, name, args)
      })
    }
    if (catalog.tools.size === 0) {
      server.server.registerCapabilities({ tools: { listChanged: true } })
      server.server.setRequestHandler('tools/list', () => ({ tools: [] }))
    }
    return server
  }

  private acquirePooledServer(catalog: HostToolCatalog): McpServer {
    return this.serverPools.get(catalog.signature)?.pop() ?? this.createPooledServer(catalog)
  }

  private releasePooledServer(signature: string, server: McpServer): void {
    server.server.onclose = undefined
    if (this.httpServer === undefined) return
    const pool = this.serverPools.get(signature) ?? []
    this.serverPools.set(signature, pool)
    if (pool.length < MAX_POOLED_SERVERS_PER_PROFILE) pool.push(server)
  }

  async start(): Promise<void> {
    if (this.httpServer !== undefined && this.baseUrl !== undefined) return
    if (this.startPromise !== undefined) return await this.startPromise
    this.startPromise = this.initializeServer()
    try {
      await this.startPromise
    } finally {
      this.startPromise = undefined
    }
  }

  private async initializeServer(): Promise<void> {
    await this.ensureShimFile()
    const server = createServer((request, response) => {
      void this.handleRequest(request, response).catch((error: unknown) => {
        log.warn('[host-mcp] request handler failed', { reason: error instanceof Error ? error.message : String(error) })
        if (!response.writableEnded) sendJson(response, 500, { error: 'Internal server error' })
      })
    })
    server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS
    server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS
    this.httpServer = server
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.once('listening', () => {
          server.off('error', reject)
          resolve()
        })
        server.listen(0, '127.0.0.1')
      })
      this.sessionSweepTimer = setInterval(() => this.pruneExpiredSessions(), this.sessionSweepIntervalMs)
      this.sessionSweepTimer.unref?.()
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('Host MCP endpoint did not bind to a TCP port')
      this.baseUrl = `http://127.0.0.1:${String(address.port)}${HOST_MCP_PATH}`
    } catch (error) {
      this.httpServer = undefined
      this.baseUrl = undefined
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw error
    }
  }

  async stop(): Promise<void> {
    if (this.startPromise !== undefined) await this.startPromise.catch(() => {})
    this.sessions.clear()
    this.serverPools.clear()
    if (this.sessionSweepTimer !== undefined) clearInterval(this.sessionSweepTimer)
    this.sessionSweepTimer = undefined
    const server = this.httpServer
    this.httpServer = undefined
    this.baseUrl = undefined
    const shimDirectory = this.shimDirectory
    this.shimDirectory = undefined
    this.shimPath = undefined
    this.shimPromise = undefined
    if (shimDirectory !== undefined) await rm(shimDirectory, { recursive: true, force: true })
    if (server === undefined) return
    const closePromise = new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)))
    })
    server.closeAllConnections()
    await closePromise
  }

  private async ensureShimFile(): Promise<string> {
    if (this.shimPath !== undefined) return this.shimPath
    if (this.shimPromise !== undefined) return await this.shimPromise
    this.shimPromise = this.writeShimFile()
    try {
      return await this.shimPromise
    } finally {
      this.shimPromise = undefined
    }
  }

  private async writeShimFile(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'bitsentry-host-mcp-'))
    const shimPath = join(directory, HOST_MCP_SHIM_FILE_NAME)
    try {
      await writeFile(shimPath, HOST_MCP_SHIM_SOURCE, { mode: 0o600 })
      this.shimDirectory = directory
      this.shimPath = shimPath
      return shimPath
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
  }

  async createSession(context: HostToolContext, ttlMs = DEFAULT_SESSION_TTL_MS): Promise<HostMcpEndpoint> {
    await this.start()
    const catalog = hostToolCatalogFor(context)
    const token = randomBytes(32).toString('base64url')
    const tokenDigest = hashToken(token)
    const tokenKey = tokenDigest.toString('hex')
    const contextId = randomBytes(16).toString('base64url')
    this.sessions.set(tokenKey, {
      tokenKey, tokenDigest, contextId, context, catalog, lastAlive: captureClock(), ttlMs, activeRequests: 0,
    })
    if (this.baseUrl === undefined) throw new Error('Host MCP endpoint is not running')
    const shimPath = await this.ensureShimFile()
    return {
      url: this.baseUrl,
      token,
      contextId,
      command: process.execPath,
      args: [shimPath],
      env: {
        BITSENTRY_MCP_URL: this.baseUrl,
        BITSENTRY_MCP_TOKEN: token,
        BITSENTRY_MCP_CONTEXT_ID: contextId,
        ELECTRON_RUN_AS_NODE: '1',
      },
      agentSessionId: context.session.id,
      toolNames: [...catalog.tools.keys()],
      scopeOptions: scopeOptionsFor(context.session, context),
      bindIdentity: (identity) => this.bindSessionIdentity(tokenKey, identity),
    }
  }

  private bindSessionIdentity(parentTokenKey: string, identity: HostMcpIdentity): () => void {
    const parent = this.sessions.get(parentTokenKey)
    if (parent === undefined) throw new Error('Host MCP session is closed')
    const identityDigest = hashToken(identity.token)
    const identityKey = identityDigest.toString('hex')
    if (identityKey === parentTokenKey) throw new Error('Bound MCP identity token must differ from the session token')
    const bound: HostMcpSession = {
      ...parent, tokenKey: identityKey, tokenDigest: identityDigest, parentTokenKey, contextId: identity.contextId, activeRequests: 0,
    }
    this.sessions.set(identityKey, bound)
    return () => {
      if (this.sessions.get(identityKey) === bound) this.sessions.delete(identityKey)
    }
  }

  closeSession(token: string): void {
    const tokenKey = hashToken(token).toString('hex')
    this.sessions.delete(tokenKey)
    for (const [key, { parentTokenKey }] of this.sessions) {
      if (parentTokenKey === tokenKey) this.sessions.delete(key)
    }
  }

  private findActiveSession(receivedToken: string | undefined, now: DualClockTimestamp): HostMcpSession | undefined {
    if (receivedToken === undefined) return undefined
    const receivedDigest = hashToken(receivedToken)
    const tokenKey = receivedDigest.toString('hex')
    const session = this.sessions.get(tokenKey)
    if (session === undefined) return undefined
    if (receivedDigest.length !== session.tokenDigest.length || !timingSafeEqual(receivedDigest, session.tokenDigest)) {
      return undefined
    }
    if (isSessionExpired(session, now)) {
      this.sessions.delete(tokenKey)
      return undefined
    }
    return session
  }

  private pruneExpiredSessions(): void {
    const now = captureClock()
    for (const [key, session] of this.sessions) {
      if (isSessionExpired(session, now)) this.sessions.delete(key)
    }
  }

  private reject(
    request: IncomingMessage,
    response: ServerResponse,
    statusCode: number,
    reason: string,
    error: string,
    extraHeaders?: Record<string, string>,
  ): void {
    log.warn('[host-mcp] request rejected', { agentSessionId: 'unknown', reason, method: request.method, path: request.url })
    sendJson(response, statusCode, { error }, extraHeaders)
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.headers.origin !== undefined) {
      this.reject(request, response, 403, 'origin_header_present', 'Forbidden', { 'cache-control': 'no-store' })
      return
    }
    if (request.url?.split('?')[0] !== HOST_MCP_PATH) {
      this.reject(request, response, 404, 'path_not_found', 'Not found')
      return
    }
    const receivedToken = readBearerToken(request.headers.authorization)
    const now = captureClock()
    const session = this.findActiveSession(receivedToken, now)
    if (session === undefined) {
      const reason = receivedToken === undefined ? 'missing_bearer_token' : 'invalid_or_expired_token'
      this.reject(request, response, 401, reason, 'Unauthorized', { 'cache-control': 'no-store', 'www-authenticate': 'Bearer' })
      return
    }
    touchSessionAlive(session, now)
    session.activeRequests += 1
    const store: RequestStore = { session }
    try {
      if (request.headers['mcp-session-id'] !== undefined) {
        sendJson(response, 400, {
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Stateless host MCP endpoint does not accept mcp-session-id headers' },
          id: null,
        })
        return
      }
      const body = await readMcpRequestBody(request)
      await this.requestStorage.run(store, async () => {
        await this.nodeMcpHandler(request, response, body)
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid MCP request'
      const isTooLarge = message === BODY_TOO_LARGE
      const payload = { jsonrpc: '2.0', error: { code: -32700, message }, id: null }
      sendJson(response, isTooLarge ? 413 : 400, payload, isTooLarge ? { connection: 'close' } : undefined)
    } finally {
      if (store.server !== undefined) {
        await store.server.close().catch(() => {})
        this.releasePooledServer(session.catalog.signature, store.server)
      }
      session.activeRequests -= 1
    }
  }
}
