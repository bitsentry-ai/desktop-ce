import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JsonObject, JsonValue } from '@bitsentry-ce/core/shared/json'
import { jsonValueSchema } from '@bitsentry-ce/core/shared/json'
import { asRecord } from '@bitsentry-ce/core/shared/values'
import type { ExternalMcpGatewayPort } from '@bitsentry-ce/core/features/mcp'
import type { HostToolContext } from '@bitsentry-ce/core/features/agent-runtime'
import { HostMcpServerService, type HostMcpEndpoint } from '@bitsentry-ce/coding-agents/host-mcp-server.service'
import { HOST_MCP_SHIM_SOURCE } from '@bitsentry-ce/coding-agents/host-mcp-shim-source'

const VER = '2026-07-28'
const hosts: HostMcpServerService[] = []
const stubs: Server[] = []
const dirs: string[] = []

function ctx(sessionId = 's1'): HostToolContext {
  return { gateway: { listExecutable: vi.fn().mockResolvedValue([]), getRunbookContext: vi.fn(), start: vi.fn(), get: vi.fn(), getLatestForIncidentThread: vi.fn(), waitForCompletion: vi.fn(), subscribe: vi.fn(), cancel: vi.fn() }, session: { id: sessionId } }
}
function modern(body: JsonObject): JsonObject {
  const params = asRecord(body.params)
  return { ...body, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': VER, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }
}
function post(ep: HostMcpEndpoint, body: JsonObject, opts: { token?: string; headers?: Record<string, string>; noAuth?: boolean } = {}): Promise<Response> {
  const method = typeof body.method === 'string' ? body.method : ''
  return fetch(ep.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': VER, 'mcp-method': method, ...(opts.noAuth ? {} : { authorization: `Bearer ${opts.token ?? ep.token}` }), ...opts.headers }, body: JSON.stringify(body) })
}
async function writeShim(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'bs-shim-')); dirs.push(d)
  const p = join(d, 'shim.cjs'); await writeFile(p, HOST_MCP_SHIM_SOURCE, { mode: 0o600 }); return p
}
async function startStub(fn: (body: string, headers: Record<string, string | string[] | undefined>, end: (s: number, h: Record<string, string>, b?: string) => void, onAbort: (cb: () => void) => void) => void): Promise<string> {
  const s = createServer((req, res) => {
    const chunks: Buffer[] = []
    const onAbort = (cb: () => void): void => { res.once('close', () => { if (!res.writableEnded) { cb() } }) }
    const end = (code: number, hdrs: Record<string, string>, b?: string): void => { res.writeHead(code, hdrs); res.end(b) }
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => fn(Buffer.concat(chunks).toString('utf8'), req.headers, end, onAbort))
  })
  stubs.push(s); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const a = s.address(); if (!a || typeof a === 'string') throw new Error('Expected TCP port')
  return `http://127.0.0.1:${String(a.port)}/mcp`
}
function spawnShim(shimPath: string, url: string, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, [shimPath], { env: { ...process.env, BITSENTRY_MCP_URL: url, BITSENTRY_MCP_TOKEN: 'tok', BITSENTRY_MCP_CONTEXT_ID: 'ctx', ELECTRON_RUN_AS_NODE: '1', ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] })
  const messages: JsonValue[] = []; let buf = ''; let stderr = ''
  child.stdout.on('data', (c: Buffer) => { buf += c.toString('utf8'); const lines = buf.split('\n'); buf = lines.pop() ?? ''; for (const l of lines) if (l) messages.push(jsonValueSchema.parse(JSON.parse(l))) })
  child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8') })
  return { messages, stderr: () => stderr, exited: new Promise<number | null>((res, rej) => { child.once('error', rej); child.once('close', res) }), writeRaw: (d: string) => child.stdin.write(d), send: (b: JsonObject) => child.stdin.write(`${JSON.stringify(b)}\n`), end: () => child.stdin.end() }
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop()))
  await Promise.all(stubs.splice(0).map((s) => { s.closeAllConnections(); return new Promise<void>((r) => s.close(() => r())) }))
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

describe('HostMcpServerService hardening and fast-path', () => {
  it('blocks Origin with 403 before auth and cleans up bound identities on closeSession', async () => {
    const host = new HostMcpServerService(); hosts.push(host)
    const a = await host.createSession(ctx('a')); const b = await host.createSession(ctx('b'))
    expect((await post(a, modern({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), { noAuth: true, headers: { origin: 'https://evil.example' } })).status).toBe(403)
    const unbind1 = a.bindIdentity({ token: 'p1', contextId: 'c1' })
    a.bindIdentity({ token: 'p2', contextId: 'c2' }); b.bindIdentity({ token: 'shared', contextId: 'cb' })
    expect(() => a.bindIdentity({ token: a.token, contextId: 'dup' })).toThrow()
    expect((await post(a, modern({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), { token: 'p1' })).status).toBe(200)
    unbind1()
    expect((await post(a, modern({ jsonrpc: '2.0', id: 3, method: 'tools/list' }), { token: 'p1' })).status).toBe(401)
    host.closeSession(a.token)
    expect((await post(a, modern({ jsonrpc: '2.0', id: 4, method: 'tools/list' }), { token: 'p2' })).status).toBe(401)
    expect((await post(b, modern({ jsonrpc: '2.0', id: 5, method: 'tools/list' }), { token: 'shared' })).status).toBe(200)
  })

  it('serves cached tools/list via direct JSON Buffer fast-path and still rejects invalid envelopes/sessions', async () => {
    const host = new HostMcpServerService(); hosts.push(host)
    const ep = await host.createSession(ctx('fast-a'))
    const ep2 = await host.createSession(ctx('fast-b'))
    const warm = await post(ep, modern({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    const warmJson = jsonValueSchema.parse(await warm.json()) as { id: number; result: { tools: Array<{ name: string }> } }
    const fast = await post(ep2, modern({ jsonrpc: '2.0', id: 'fast-2', method: 'tools/list' }))
    const fastText = await fast.text()
    expect(fast.status).toBe(200)
    expect(fast.headers.get('content-type')).toBe('application/json')
    expect(Number(fast.headers.get('content-length'))).toBe(Buffer.byteLength(fastText, 'utf8'))
    const fastJson = jsonValueSchema.parse(JSON.parse(fastText)) as { id: string; result: { tools: Array<{ name: string }> } }
    expect(fastJson.id).toBe('fast-2')
    expect(fastJson.result).toEqual(warmJson.result)
    const fastNum = await post(ep, modern({ jsonrpc: '2.0', id: 42, method: 'tools/list' }))
    expect(fastNum.headers.get('content-type')).toBe('application/json')
    expect(jsonValueSchema.parse(await fastNum.json())).toEqual({ jsonrpc: '2.0', id: 42, result: warmJson.result })
    const sseFallback = await post(ep, modern({ jsonrpc: '2.0', id: 6, method: 'tools/list' }), { headers: { accept: 'text/event-stream' } })
    expect(sseFallback.status).not.toBe(500)
    expect((await post(ep, modern({ jsonrpc: '2.0', id: 3, method: 'tools/list' }), { headers: { 'mcp-session-id': 'legacy' } })).status).toBe(400)
    expect((await post(ep, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).status).toBe(400)
    expect((await post(ep, modern({ jsonrpc: '2.0', id: 5, method: 'initialize' }))).status).toBe(404)
  })

  it('answers tools/list the same way cold and warm when a profile has no tools', async () => {
    const host = new HostMcpServerService(); hosts.push(host)
    const ep = await host.createSession({ ...ctx('empty'), toolProfile: 'runbook_step' })
    const list = async (id: number, accept: string): Promise<JsonValue> => {
      const res = await post(ep, modern({ jsonrpc: '2.0', id, method: 'tools/list' }), { headers: { accept } })
      const text = await res.text(); const data = text.split('\n').find((l) => l.startsWith('data:'))?.slice(5)
      return asRecord(jsonValueSchema.parse(JSON.parse(data ?? text))).result
    }
    const cold = await list(1, 'application/json, text/event-stream')
    expect(asRecord(cold).tools).toEqual([])
    expect(await list(2, 'application/json, text/event-stream')).toEqual(cold)
  })

  it('isolates pooled McpServer sessions via AsyncLocalStorage under sequential and concurrent calls', async () => {
    const host = new HostMcpServerService(); hosts.push(host)
    const unused = vi.fn()
    const mcpGateway: ExternalMcpGatewayPort = {
      listServers: unused, searchTools: unused, describeTool: unused,
      invokeTool: async ({ arguments: { delayMs } }, invocation) => {
        await new Promise((r) => setTimeout(r, Number(delayMs)))
        return { ok: true, output: invocation?.sessionId ?? 'no session' }
      },
    }
    const a = await host.createSession({ ...ctx('alpha'), mcpGateway })
    const b = await host.createSession({ ...ctx('beta'), mcpGateway })
    const call = async (ep: HostMcpEndpoint, id: number, delayMs: number): Promise<string> => {
      const res = await post(ep, modern({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'invoke_mcp_tool', arguments: { contextId: ep.contextId, serverName: 'echo', toolName: 'session', arguments: { delayMs } } } }), { headers: { 'mcp-name': 'invoke_mcp_tool' } })
      expect(res.status).toBe(200)
      const text = await res.text()
      let line = text
      if (res.headers.get('content-type')?.includes('text/event-stream')) {
        line = text.split('\n').find((l) => l.startsWith('data:'))?.slice(5).trim() ?? ''
      }
      const parsed = asRecord(jsonValueSchema.parse(JSON.parse(line)))
      const content = asRecord(parsed.result).content
      const first = Array.isArray(content) ? asRecord(content[0]).text : ''
      return typeof first === 'string' ? first : ''
    }
    expect(await call(a, 1, 0)).toContain('alpha')
    expect(await call(b, 2, 0)).toContain('beta')
    const [ra, rb] = await Promise.all([call(a, 3, 25), call(b, 4, 5)])
    expect(ra).toContain('alpha')
    expect(rb).toContain('beta')
  })
})

describe('host MCP shim hardening', () => {
  it('preserves U+2028/U+2029 across chunk splits and base64-encodes non-ASCII mcp-name', async () => {
    const shimPath = await writeShim(); const seenNames: string[] = []; const texts: string[] = []
    const url = await startStub((body, headers, end) => {
      const p = asRecord(JSON.parse(body)); seenNames.push(String(headers['mcp-name'] ?? ''))
      const args = asRecord(asRecord(p.params).arguments); if (typeof args.text === 'string') texts.push(args.text)
      end(200, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: p.id ?? null, result: { ok: true } }))
    })
    const shim = spawnShim(shimPath, url); const sep = 'a\u2028b\u2029c'
    const frame = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'outil_café', arguments: { text: sep } } })}\r\n`
    const cut = frame.indexOf('\u2028') + 1; shim.writeRaw(frame.slice(0, cut)); shim.writeRaw(frame.slice(cut)); shim.end()
    await expect(shim.exited).resolves.toBe(0)
    expect(texts).toEqual([sep])
    expect(seenNames).toEqual([`=?base64?${Buffer.from('outil_café', 'utf8').toString('base64')}?=`])
  })

  it('aborts in-flight tools/call when notifications/cancelled arrives', async () => {
    const shimPath = await writeShim(); let aborted = false; let ready = (): void => undefined
    const started = new Promise<void>((r) => { ready = r })
    const url = await startStub((body, _h, end, onAbort) => {
      const p = asRecord(JSON.parse(body))
      if (p.id === 'slow') { onAbort(() => { aborted = true }); ready(); return }
      end(200, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: p.id ?? null, result: { ok: true } }))
    })
    const shim = spawnShim(shimPath, url, { BITSENTRY_MCP_TOOL_TIMEOUT_MS: '5000' })
    shim.send({ jsonrpc: '2.0', id: 'slow', method: 'tools/call', params: { name: 'wait', arguments: {} } })
    await started
    shim.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'slow' } })
    shim.send({ jsonrpc: '2.0', id: 'fast', method: 'tools/call', params: { name: 'quick', arguments: {} } })
    await vi.waitFor(() => { expect(aborted).toBe(true); expect(shim.messages).toEqual([{ jsonrpc: '2.0', id: 'fast', result: { ok: true } }]) }, { timeout: 2_000 })
    shim.end(); await expect(shim.exited).resolves.toBe(0)
  })
})
