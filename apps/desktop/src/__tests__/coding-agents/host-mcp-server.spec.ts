import type { JsonObject, JsonValue } from '@bitsentry-ce/core/shared/json'
import { jsonValueSchema } from '@bitsentry-ce/core/shared/json'
import { asRecord } from '@bitsentry-ce/core/shared/values'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { request as createHttpRequest } from 'node:http'
import { HostMcpServerService, type HostMcpEndpoint } from '@bitsentry-ce/coding-agents/host-mcp-server.service'
import type { HostToolContext } from '@bitsentry-ce/core/features/agent-runtime'
import type { RunbookExecutionRecord } from '@bitsentry-ce/core/features/runbooks/desktop-runbook.types'

const servers: HostMcpServerService[] = []
const MCP_PROTOCOL_VERSION = '2026-07-28'

function modernMcpRequest(body: JsonObject, contextId: string): JsonObject {
  const params = asRecord(body.params)
  const toolArgs = body.method === 'tools/call' ? asRecord(params.arguments) : undefined
  const argsPatch: JsonObject = toolArgs ? { arguments: { contextId, ...toolArgs } } : {}
  return {
    ...body,
    params: {
      ...params,
      ...argsPatch,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': { name: 'bitsentry-test-client', version: '1.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  }
}

function createContext(): HostToolContext {
  return {
    gateway: {
      listExecutable: vi.fn().mockResolvedValue([]),
      getRunbookContext: vi.fn(),
      start: vi.fn(),
      get: vi.fn(),
      getLatestForIncidentThread: vi.fn(),
      waitForCompletion: vi.fn(),
      subscribe: vi.fn(),
      cancel: vi.fn(),
    },
    session: { id: 'session-1' },
  }
}

function makeExecution(overrides: Partial<RunbookExecutionRecord> = {}): RunbookExecutionRecord {
  return {
    executionId: '11111111-1111-4111-8111-111111111111',
    runbookId: 'rb-kanye-rest',
    runbookTitle: 'Kanye Rest',
    status: 'running',
    startedAt: '2026-07-31T00:00:00.000Z',
    source: 'agent',
    steps: [],
    ...overrides,
  }
}

async function request(endpoint: HostMcpEndpoint, body: JsonObject, token = endpoint.token) {
  const modernBody = modernMcpRequest(body, endpoint.contextId)
  const method = typeof modernBody.method === 'string' ? modernBody.method : ''
  const callParams = method === 'tools/call' ? asRecord(modernBody.params) : null
  const toolName = callParams !== null && typeof callParams.name === 'string' ? callParams.name : undefined
  return await fetch(endpoint.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      'mcp-method': method,
      ...(toolName === undefined ? {} : { 'mcp-name': toolName }),
    },
    body: JSON.stringify(modernBody),
  })
}

async function readMcpResponse(response: Response): Promise<JsonValue> {
  const body = await response.text()
  const isEventStream = response.headers.get('content-type')?.includes('text/event-stream') === true
  const payload = isEventStream ? body.split('\n').find((e) => e.startsWith('data:'))?.slice(5).trim() : body
  return jsonValueSchema.parse(JSON.parse(payload ?? ''))
}

async function requestThroughShim(endpoint: HostMcpEndpoint, body: JsonObject): Promise<JsonValue> {
  return await new Promise((resolve, reject) => {
    const child = spawn(endpoint.command, endpoint.args, { env: { ...process.env, ...endpoint.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code !== 0 && code !== null) {
        reject(new Error(stderr || `Shim exited with ${String(code)}`))
        return
      }
      const line = stdout.split('\n').find((l) => l.length > 0)
      resolve(jsonValueSchema.parse(JSON.parse(line ?? '')))
    })
    child.stdin.end(`${JSON.stringify(body)}\n`)
  })
}

async function requestExpectingDisconnect(endpoint: HostMcpEndpoint): Promise<void> {
  const url = new URL(endpoint.url)
  const body = JSON.stringify(modernMcpRequest({ jsonrpc: '2.0', id: 12, method: 'tools/list' }, endpoint.contextId))
  await new Promise<void>((resolve, reject) => {
    const clientRequest = createHttpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: {
        authorization: `Bearer ${endpoint.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        'mcp-method': 'tools/list',
      },
    }, (response) => {
      response.resume()
      response.once('aborted', resolve)
      response.once('error', resolve)
      response.once('end', () => reject(new Error('Expected the partial response to be destroyed')))
    })
    clientRequest.once('error', resolve)
    clientRequest.end(body)
  })
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => await server.stop()))
})

describe('HostMcpServerService', () => {
  it('enforces session tokens, rejects foreign context handles, and isolates concurrent requests', async () => {
    const server = new HostMcpServerService()
    servers.push(server)
    const endpoint = await server.createSession(createContext())

    await expect(request(endpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'wrong-token'))
      .resolves.toMatchObject({ status: 401 })

    const ok = await request(endpoint, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_runbooks', arguments: {} } })
    expect(ok.status).toBe(200)
    expect(await readMcpResponse(ok)).toMatchObject({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text' }] } })

    for (const name of ['execute_runbook', 'list_runbooks', 'list_connectors'] as const) {
      const denied = await request(endpoint, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: { contextId: 'foreign-context' } } })
      expect(await readMcpResponse(denied)).toMatchObject({
        result: { isError: true, content: [{ type: 'text', text: expect.stringContaining('INVALID_CONTEXT_HANDLE') }] },
      })
    }

    const concurrent = await Promise.all(Array.from({ length: 8 }, async (_v, i) => {
      const res = await request(endpoint, { jsonrpc: '2.0', id: i + 10, method: 'tools/list' })
      return await readMcpResponse(res)
    }))
    expect(concurrent).toEqual(Array.from({ length: 8 }, (_v, i) =>
      expect.objectContaining({ id: i + 10, result: expect.objectContaining({ tools: expect.any(Array) }) }),
    ))
  })

  it('rejects closed and expired sessions', async () => {
    const server = new HostMcpServerService(1)
    servers.push(server)
    const closed = await server.createSession(createContext())
    server.closeSession(closed.token)
    await expect(request(closed, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).resolves.toMatchObject({ status: 401 })

    const expired = await server.createSession(createContext(), 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await expect(request(expired, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).resolves.toMatchObject({ status: 401 })
  })

  it('destroys a partial response without poisoning the host error path', async () => {
    let failNext = true
    const server = new HostMcpServerService(undefined, (real) => async (...handlerArgs) => {
      if (failNext) {
        failNext = false
        handlerArgs[1].writeHead(200)
        throw new Error('late handler failure')
      }
      return real(...handlerArgs)
    })
    servers.push(server)
    const endpoint = await server.createSession(createContext())

    await expect(requestExpectingDisconnect(endpoint)).resolves.toBeUndefined()
    await expect(request(endpoint, { jsonrpc: '2.0', id: 13, method: 'tools/list' })).resolves.toMatchObject({ status: 200 })
  })

  it('bridges legacy stdio clients via the shim and returns JSON-RPC errors when unreachable', async () => {
    const server = new HostMcpServerService()
    servers.push(server)
    const context = createContext()
    const running = makeExecution()
    const completed = makeExecution({ status: 'completed', completedAt: '2026-07-31T00:00:11.000Z' })
    context.session.latestRunbookExecutionId = running.executionId
    context.gateway.get = vi.fn().mockResolvedValue(running)
    context.gateway.waitForCompletion = async () => {
      await new Promise((resolve) => setTimeout(resolve, 250))
      return completed
    }
    const endpoint = await server.createSession(context)
    endpoint.env.BITSENTRY_MCP_SHORT_TIMEOUT_MS = '100'
    endpoint.env.BITSENTRY_MCP_TOOL_TIMEOUT_MS = '2000'

    await expect(requestThroughShim(endpoint, {
      jsonrpc: '2.0', id: 3, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy-cli', version: '1.0.0' } },
    })).resolves.toMatchObject({ jsonrpc: '2.0', id: 3, result: { protocolVersion: '2025-11-25' } })

    await expect(requestThroughShim(endpoint, {
      jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_runbook_execution', arguments: { waitForCompletion: true } },
    })).resolves.toMatchObject({ jsonrpc: '2.0', id: 4, result: { content: [{ text: expect.stringContaining('completed') }] } })

    const unavailable = { ...endpoint, env: { ...endpoint.env, BITSENTRY_MCP_URL: 'http://127.0.0.1:1/mcp' } }
    await expect(requestThroughShim(unavailable, { jsonrpc: '2.0', id: 6, method: 'tools/list' }))
      .resolves.toMatchObject({ jsonrpc: '2.0', id: 6, error: { code: -32000 } })
  }, 10_000)
})
