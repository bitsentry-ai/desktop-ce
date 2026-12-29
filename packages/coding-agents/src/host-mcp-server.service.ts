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
import { jsonObjectSchema, jsonValueSchema } from '@bitsentry-ce/core/shared/json'
import { isRecord } from '@bitsentry-ce/core/shared/values'
import { z } from 'zod'

const HOST_MCP_PATH = '/mcp'
const MCP_PROTOCOL_VERSION = '2026-07-28'
const SERVER_INFO = { name: 'bitsentry-host-tools', version: '1.0.0' } as const
const TOOLS_LIST_META = {
  _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
  cacheScope: 'private',
  resultType: 'complete',
  ttlMs: 0,
} as const
const TOOLS_LIST_PREFIX = Buffer.from('{"jsonrpc":"2.0","id":', 'utf8')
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

const cachedToolInputSchema = z.object({
  type: z.literal('object'),
  properties: z.record(z.string(), jsonObjectSchema).optional(),
  required: z.array(z.string()).optional(),
}).catchall(jsonValueSchema)

interface ToolsList {
  tools: Array<{ name: string; description: string; inputSchema: z.infer<typeof cachedToolInputSchema> }>
  /** The end of a finished `tools/list` reply, after its request id. */
  replySuffix: Buffer
}

function captureClock(): DualClockTimestamp {
  return { wallMs: Date.now(), monotonicMs: performance.now() }
}

function idleElapsedMs(now: DualClockTimestamp, since: DualClockTimestamp): number {
  return Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs)
}

function isSessionExpired(session: HostMcpSession, now: DualClockTimestamp): boolean {
  return session.activeRequests === 0 && idleElapsedMs(now, session.lastAlive) >= session.ttlMs
}

function touchSessionAlive(session: HostMcpSession, now: DualClockTimestamp): void {
  const thresholdMs = Math.min(ALIVE_UPDATE_INTERVAL_MS, session.ttlMs / 4)
  if (idleElapsedMs(now, session.lastAlive) < thresholdMs) return
  session.lastAlive.wallMs = now.wallMs
  session.lastAlive.monotonicMs = now.monotonicMs
}

function hashToken(token: string): Buffer {
  return hash('sha256', token, 'buffer')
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
        resolve(body.length === 0 ? undefined : JSON.parse(body) as JsonValue)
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

function listTools(catalog: HostToolCatalog, server: McpServer): ToolsList {
  const tools = Array.from(catalog.tools.values(), ({ name, description }) => {
    const { data = { type: 'object' as const } } = cachedToolInputSchema.safeParse(server.toolInputSchemaJson(name))
    return { name, description, inputSchema: data }
  })
  return { tools, replySuffix: Buffer.from(`,"result":${JSON.stringify({ ...TOOLS_LIST_META, tools })}}`, 'utf8') }
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function hasValidModernMeta(params: JsonObject): boolean {
  const meta = params._meta
  if (!isRecord(meta)) return false
  if (meta['io.modelcontextprotocol/protocolVersion'] !== MCP_PROTOCOL_VERSION) return false
  const clientInfo = meta['io.modelcontextprotocol/clientInfo']
  if (!isRecord(clientInfo) || typeof clientInfo.name !== 'string' || clientInfo.name.length === 0) return false
  return typeof clientInfo.version === 'string' && isRecord(meta['io.modelcontextprotocol/clientCapabilities'])
}

function acceptsJson(accept: string | undefined): boolean {
  if (accept === undefined) return true
  const lower = accept.toLowerCase()
  return lower.includes('application/json') || lower.includes('*/*')
}

function extractFastPathToolsListId(request: IncomingMessage, body: JsonValue | undefined): string | number | undefined {
  if (request.method !== 'POST' || !isRecord(body)) return undefined
  if (request.headers['mcp-session-id'] !== undefined) return undefined
  if (request.headers['mcp-protocol-version'] !== MCP_PROTOCOL_VERSION) return undefined
  if (request.headers['mcp-method'] !== 'tools/list') return undefined
  if (request.headers['content-type']?.toLowerCase().includes('application/json') !== true) return undefined
  if (!acceptsJson(request.headers.accept)) return undefined
  if (body.jsonrpc !== '2.0' || body.method !== 'tools/list') return undefined
  const id = body.id
  if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isFinite(id))) return undefined
  if (!isRecord(body.params) || body.params.cursor !== undefined) return undefined
  return hasValidModernMeta(body.params) ? id : undefined
}

export class HostMcpServerService {
  private readonly sessions = new Map<string, HostMcpSession>()
  private readonly serverPools = new Map<string, McpServer[]>()
  private readonly toolsLists = new Map<string, ToolsList>()
  private readonly requestStorage = new AsyncLocalStorage<RequestStore>()
  private readonly hasCustomNodeHandler: boolean
  private httpServer: Server | undefined
  private baseUrl: string | undefined
  private shimDirectory: string | undefined
  private shimPath: string | undefined
  private shimPromise: Promise<string> | undefined
  private sessionSweepTimer: ReturnType<typeof setInterval> | undefined
  private startPromise: Promise<void> | undefined
  private readonly mcpHandler = createMcpHandler(() => {
    const store = this.requestStorage.getStore()
    if (store === undefined) {
      throw new Error('MCP request did not include an authenticated host session.')
    }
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
    this.hasCustomNodeHandler = decorateNodeMcpHandler !== undefined
    this.nodeMcpHandler = decorateNodeMcpHandler === undefined ? real : decorateNodeMcpHandler(real)
  }

  private createPooledServer(catalog: HostToolCatalog): McpServer {
    const server = new McpServer(SERVER_INFO)
    for (const { name, description, schemaWithContextId } of catalog.tools.values()) {
      server.registerTool(name, { description, inputSchema: schemaWithContextId }, async (args) => {
        const store = this.requestStorage.getStore()
        if (store === undefined) {
          throw new Error('Host MCP tool invoked outside an authenticated request context.')
        }
        return await callHostTool(store.session.context, store.session.contextId, name, args)
      })
    }
    if (catalog.tools.size === 0) server.server.registerCapabilities({ tools: { listChanged: true } })
    const list = this.toolsLists.get(catalog.signature) ?? listTools(catalog, server)
    this.toolsLists.set(catalog.signature, list)
    server.server.setRequestHandler('tools/list', () => ({ tools: list.tools }))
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
        log.warn('[host-mcp] request handler failed', { reason: errorReason(error) })
        if (!response.writableEnded) sendJson(response, 500, { error: 'Internal server error' })
      })
    })
    server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS
    server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS
    this.httpServer = server
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = (): void => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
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
    const startPromise = this.startPromise
    if (startPromise !== undefined) await startPromise.catch(() => {})
    this.sessions.clear()
    this.serverPools.clear()
    this.toolsLists.clear()
    if (this.sessionSweepTimer !== undefined) clearInterval(this.sessionSweepTimer)
    this.sessionSweepTimer = undefined
    const server = this.httpServer
    this.httpServer = undefined
    this.baseUrl = undefined
    const shimDirectory = this.shimDirectory
    this.shimDirectory = undefined
    this.shimPath = undefined
    this.shimPromise = undefined
    if (shimDirectory !== undefined) {
      await rm(shimDirectory, { recursive: true, force: true })
    }
    if (server === undefined) return
    const closePromise = new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error))
    })
    server.closeAllConnections()
    await closePromise
  }

  // CLIs spawn the shim themselves, so it must exist as a plain file outside
  // the app bundle (electron-vite folds this package into out/main; packaged
  // apps serve code from asar, which external processes cannot execute from).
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

  async createSession(
    context: HostToolContext,
    ttlMs = DEFAULT_SESSION_TTL_MS,
  ): Promise<HostMcpEndpoint> {
    await this.start()
    const catalog = hostToolCatalogFor(context)
    const token = randomBytes(32).toString('base64url')
    const tokenDigest = hashToken(token)
    const tokenKey = tokenDigest.toString('hex')
    const contextId = randomBytes(16).toString('base64url')
    const session: HostMcpSession = {
      tokenKey,
      tokenDigest,
      contextId,
      context,
      catalog,
      lastAlive: captureClock(),
      ttlMs,
      activeRequests: 0,
    }
    this.sessions.set(tokenKey, session)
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
        // Inside Electron, process.execPath is the app binary, not node.
        // Without this flag a spawned shim boots a full Electron instance
        // that never speaks MCP on stdio, and the CLI stalls on startup.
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
    if (identityKey === parentTokenKey) {
      throw new Error('Bound MCP identity token must differ from the session token')
    }
    const bound: HostMcpSession = {
      ...parent,
      tokenKey: identityKey,
      tokenDigest: identityDigest,
      parentTokenKey,
      contextId: identity.contextId,
      activeRequests: 0,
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
      await this.dispatchAuthenticatedRequest(request, response, store)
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

  private async dispatchAuthenticatedRequest(
    request: IncomingMessage,
    response: ServerResponse,
    store: RequestStore,
  ): Promise<void> {
    if (request.headers['mcp-session-id'] !== undefined) {
      sendJson(response, 400, {
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Stateless host MCP endpoint does not accept mcp-session-id headers' },
        id: null,
      })
      return
    }
    const body = await readMcpRequestBody(request)
    if (!this.hasCustomNodeHandler && this.tryFastPathToolsList(request, response, store.session, body)) {
      return
    }
    await this.requestStorage.run(store, async () => {
      await this.nodeMcpHandler(request, response, body)
    })
  }

  private tryFastPathToolsList(
    request: IncomingMessage,
    response: ServerResponse,
    session: HostMcpSession,
    body: JsonValue | undefined,
  ): boolean {
    const suffix = this.toolsLists.get(session.catalog.signature)?.replySuffix
    if (suffix === undefined) return false
    const id = extractFastPathToolsListId(request, body)
    if (id === undefined) return false
    const reply = Buffer.concat([TOOLS_LIST_PREFIX, Buffer.from(JSON.stringify(id), 'utf8'), suffix])
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': reply.length })
    response.end(reply)
    return true
  }
}
