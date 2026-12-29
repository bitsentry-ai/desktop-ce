import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentRuntimeService, type AgentRuntimeLlmAdapter } from '@bitsentry-ce/coding-agents/agent-runtime.service'
import { createDesktopMcpAccess, type DesktopMcpAccess } from '@bitsentry-ce/coding-agents/createDesktopMcpAccess'
import { createDesktopStateHandlers } from '@bitsentry-ce/core/features/desktop-state/desktop-state.handlers'
import { createMcpAccessHandler, createMcpAccessKey, findMcpAccessKey } from '@bitsentry-ce/core/features/mcp-access'
import type { JsonObject } from '@bitsentry-ce/core/shared/json'
import { createAgentRuntimeRunbookGateway } from '../helpers/createAgentRuntimeRunbookGateway'
import { createMemoryDatabase } from '../helpers/createMemoryDatabase'

const INCIDENT = 'incident-1'
const LLM = { providerKey: 'openai', model: 'gpt-test' } as const
const DONE = { content: 'Done.', toolProtocol: 'native_function_calling' } as const
const opened: DesktopMcpAccess[] = []

afterEach(async () => { await Promise.all(opened.splice(0).map((access) => access.stop())) })

const toolCall = (name: string, args: JsonObject, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
})

async function openAccess(chatWithTools: AgentRuntimeLlmAdapter['chatWithTools'], gateway = createAgentRuntimeRunbookGateway()) {
  const db = await createMemoryDatabase()
  await createDesktopStateHandlers(db)['incidents:saveThread']({ thread: { id: INCIDENT, title: 'Disk full' } })
  const agentRuntime = new AgentRuntimeService(() => null, { chatWithTools }, gateway)
  const access = createDesktopMcpAccess({
    db,
    agentRuntime,
    llmAdapter: { getDefaultSelection: () => Promise.resolve(LLM) },
    runbookStore: { list: () => Promise.resolve([]), get: () => Promise.resolve(null) },
    connectorRuntime: { getConnectorOperations: () => { throw new Error('This test has no connectors') } },
    windowGetter: () => null,
  })
  opened.push(access)
  const createKey = () => access.handlers['mcpAccess:createKey']({ name: 'Test client' })
  const { key } = await createKey()
  const { url, keys } = await access.handlers['mcpAccess:get']()
  const call = (token: string, name: string, args: JsonObject, headers: Record<string, string> = {}) =>
    fetch(url ?? '', toolCall(name, args, { authorization: `Bearer ${token}`, ...headers }))
  return { access, agentRuntime, call, createKey, key, keyId: keys[0].id }
}

describe('MCP access guardrails', () => {
  it('refuses a wrong key, a deleted key and a web page', async () => {
    const { access, call, createKey, key, keyId } = await openAccess(() => Promise.resolve({ ...DONE, toolCalls: [] }))
    const allowed = await call(key, 'list_incidents', {})
    expect(allowed.status).toBe(200)
    expect(await allowed.text()).toContain('Disk full')
    const other = createMcpAccessKey()
    expect((await call(other.key, 'list_incidents', {})).status).toBe(401)
    expect(findMcpAccessKey(other.key, [other])).toBe(other)
    expect(findMcpAccessKey(`${other.key}x`, [other])).toBeUndefined()
    expect((await call(key, 'list_incidents', {}, { origin: 'http://127.0.0.1' })).status).toBe(403)

    const { key: secondKey } = await createKey()
    await access.handlers['mcpAccess:deleteKey']({ id: keyId })
    expect((await call(key, 'list_incidents', {})).status).toBe(401)
    expect((await call(secondKey, 'list_incidents', {})).status).toBe(200)
  })

  it('runs with Safe Tools in a chat that has full access', async () => {
    const accessLevels: (string | undefined)[] = []
    let endFirstTurn = (): void => undefined
    const firstTurn = new Promise<void>((resolve) => { endFirstTurn = resolve })
    const { agentRuntime, call, key } = await openAccess(async ({ accessLevel }) => {
      accessLevels.push(accessLevel)
      if (accessLevels.length === 1) await firstTurn
      return { ...DONE, toolCalls: [] }
    })
    await agentRuntime.start({ prompt: 'Look at the disk', incidentThreadId: INCIDENT, accessLevel: 'full-access', llm: LLM })
    await vi.waitFor(() => { expect(accessLevels).toEqual(['full-access']) })
    expect(await (await call(key, 'send_incident_message', { incidentId: INCIDENT, message: 'Clean it up' })).text()).toContain('sent')
    endFirstTurn()
    await vi.waitFor(() => { expect(accessLevels).toEqual(['full-access', 'auto-accept-edits']) })
    expect(await (await call(key, 'start_incident', { prompt: 'Look at the network' })).text()).toContain('incidentId')
    await vi.waitFor(() => { expect(accessLevels).toEqual(['full-access', 'auto-accept-edits', 'auto-accept-edits']) })
  })

  it('asks before a read that uses a value which only another app wrote', async () => {
    const started: unknown[] = []
    const { agentRuntime, call, key } = await openAccess(({ messages }) => Promise.resolve({
      ...DONE,
      toolCalls: messages.at(-1)?.role === 'user' ? [{ id: `call-${String(messages.length)}`, name: 'execute_runbook', args: { runbookId: 'rb-1', parameterValues: { host: 'db-9' } } }] : [],
    }), createAgentRuntimeRunbookGateway({
      listExecutable: () => Promise.resolve([{
        id: 'rb-1', title: 'Read errors', description: '', revisionNumber: 1, createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z',
        actions: [{ id: 'step-1', type: 'external_source', title: 'Read errors', query: 'host:{{host}}', parameters: [{ id: 'p-1', key: 'host', defaultValue: 'web-1' }] }],
      }]),
      start: ({ parameterValues }) => { started.push(parameterValues); throw new Error('Started') },
    }))
    const typeInApp = (message: string) => agentRuntime.send({ message, incidentThreadId: INCIDENT, accessLevel: 'auto-accept-edits', llm: LLM })
    const readChat = async () => await (await call(key, 'get_incident', { incidentId: INCIDENT })).text()

    await call(key, 'send_incident_message', { incidentId: INCIDENT, message: 'Read the errors of db-9' })
    await vi.waitFor(async () => { expect(await readChat()).toMatch(/COMPLETED.*needsApproval\W+true/) })
    await typeInApp('What did you find?')
    await vi.waitFor(async () => { expect(await readChat()).toMatch(/COMPLETED.*needsApproval\W+true.*What did you find/) })
    expect(started).toEqual([])
    await typeInApp('Yes, use db-9')
    await vi.waitFor(() => { expect(started).toEqual([{ host: 'db-9' }]) })
  })

  it('hides the secrets of a runbook', async () => {
    const unused = () => { throw new Error('This test only reads a runbook') }
    const { fetch: handle } = createMcpAccessHandler({
      listIncidents: unused, getIncident: unused, startIncident: unused, sendIncidentMessage: unused, stopIncident: unused, listRunbooks: unused, listResults: unused, getResult: unused,
      getRunbook: (id) => Promise.resolve({
        id, title: 'Restart nginx', description: '', revisionNumber: 1, createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z',
        actions: [{
          id: 'step-1', type: 'http', title: 'Call the API', url: 'https://example.com/?token=url-secret', headers: [{ key: 'Authorization', value: 'Bearer header-secret' }], connectorAuth: '{"password":"login-secret"}',
          parameters: [{ id: 'p-1', key: 'password', secure: true, defaultValue: 'default-secret' }],
        }],
      }),
    })
    const reply = await (await handle(new Request('http://127.0.0.1/mcp', toolCall('get_runbook', { runbookId: 'rb-1' })))).text()
    expect(reply).toContain('Call the API')
    expect(reply).not.toMatch(/(?:url|header|login|default)-secret/)
  })
})
