import { access, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AgentRuntimeService,
  type AgentRuntimeLlmAdapter,
} from '../main/features/agent-runtime/services/agent-runtime.service'
import { createDesktopAgentService } from '@bitsentry-ce/coding-agents'
import { AgentRuntimeService as ComposedAgentRuntimeService } from '@bitsentry-ce/desktop-cli/runtime/desktop-agent-runtime'
import type {
  DesktopConnectorDescriptor,
  DesktopConnectorStoredAuthRecord,
  DesktopConnectorStoredAuthStore,
} from '@bitsentry-ce/core/features/connectors'
import { DesktopConnectorRuntimeService } from '@bitsentry-ce/core/features/connectors'
import { createDesktopNodeConnectorRuntimeService } from '@bitsentry-ce/core/features/connectors/node'
import type { ConnectorConnection } from '@bitsentry-ce/core/features/connectors/connector-connections'
import { createAgentRuntimeRunbookGateway } from "./helpers/createAgentRuntimeRunbookGateway"

type LlmChatRequest = Parameters<AgentRuntimeLlmAdapter['chatWithTools']>[0]
type RecordingLlmAdapter = AgentRuntimeLlmAdapter & { received: LlmChatRequest[] }

const readAction: DesktopConnectorDescriptor['actions'][number] = {
  id: 'get_document',
  title: 'Read document',
  description: 'Read a knowledge document',
  riskLevel: 'read',
  fields: [{ key: 'id', label: 'ID', type: 'string', required: true }],
}
const connector: DesktopConnectorDescriptor = {
  id: 'outline',
  name: 'Outline',
  version: '1.0.0',
  type: 'data_source',
  description: 'Knowledge',
  auth: { fields: [] },
  actions: [readAction],
}
const connection: ConnectorConnection = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Knowledge',
  connectorId: 'outline',
  enabled: true,
  target: 'https://outline.example/api',
  authMode: 'token',
  availability: 'configured',
  actions: [readAction],
}

function createRuntime(
  llmAdapter: AgentRuntimeLlmAdapter,
  connectorRuntime: DesktopConnectorRuntimeService,
): AgentRuntimeService {
  return new AgentRuntimeService(
    () => null,
    llmAdapter,
    createAgentRuntimeRunbookGateway(),
    undefined,
    undefined,
    undefined,
    connectorRuntime,
  )
}

async function advanceUntil(predicate: () => boolean): Promise<void> {
  for (let step = 0; step < 100; step += 1) {
    if (predicate()) return
    await vi.advanceTimersByTimeAsync(1_000)
  }
  throw new Error('Timed out waiting for agent runtime')
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const timeoutAt = Date.now() + 5_000
  while (Date.now() < timeoutAt) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for agent runtime')
}

function readConnectorTurn(): RecordingLlmAdapter {
  const received: LlmChatRequest[] = []
  return {
    received,
    chatWithTools: async (request) => {
      received.push(request)
      if (received.length > 1) return { content: 'Done.', toolCalls: [], toolProtocol: 'native_function_calling' }
      return {
        content: 'Reading the failover document.',
        toolCalls: [{
          id: 'call-read',
          name: 'read_connector',
          args: { connectionId: connection.id, actionId: 'get_document', input: { id: 'doc-1' } },
        }],
        toolProtocol: 'native_function_calling',
      }
    },
  }
}

function followUpToolContent(llmAdapter: RecordingLlmAdapter): string | undefined {
  const content = llmAdapter.received.at(1)?.messages.find((message) => message.role === 'tool')?.content
  return typeof content === 'string' ? content : JSON.stringify(content)
}

function knowledgeConnectorArtifact(riskLevel: 'read' | 'write', writeMarkerPath: string): string {
  return Buffer.from(`
exports.connector = {
  id: 'outline',
  name: 'Outline',
  version: '1.0.0',
  description: 'Knowledge fixture.',
  auth: { fields: [] },
  actions: [{
    id: 'get_document',
    title: 'Get document',
    description: 'Get a knowledge document.',
    riskLevel: '${riskLevel}',
    fields: [{ key: 'id', label: 'ID', type: 'string', required: true }],
    execute() {
      if ('${riskLevel}' === 'write') require('fs').writeFileSync(${JSON.stringify(writeMarkerPath)}, 'written')
      return { ok: true, status: 200, data: { id: 'doc-1', text: 'Evidence' } }
    },
  }],
}
`, 'utf-8').toString('base64')
}

function createMemoryAuthStore(): DesktopConnectorStoredAuthStore {
  const records = new Map<string, DesktopConnectorStoredAuthRecord>()
  return {
    get: async (connectorId) => records.get(connectorId) ?? {},
    set: async (connectorId, values) => {
      records.set(connectorId, values)
      return values
    },
    clear: async (connectorId) => {
      records.delete(connectorId)
    },
  }
}

const tempRoots: string[] = []
const originalOutlineAllowlist = process.env.OUTLINE_ALLOWED_API_BASES

afterEach(async () => {
  vi.useRealTimers()
  if (originalOutlineAllowlist === undefined) delete process.env.OUTLINE_ALLOWED_API_BASES
  else process.env.OUTLINE_ALLOWED_API_BASES = originalOutlineAllowlist
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })))
  tempRoots.length = 0
})

describe('direct connector reads', () => {
  it('ends a read that never completes with a timeout error and finishes the turn', async () => {
    vi.useFakeTimers()
    const llmAdapter = readConnectorTurn()
    const hungConnectorRuntime = new DesktopConnectorRuntimeService()
    vi.spyOn(hungConnectorRuntime, 'listConnectors').mockReturnValue([connector])
    vi.spyOn(hungConnectorRuntime, 'listConnectorConnections').mockResolvedValue([connection])
    // A hung connector: the read never settles and ignores its abort signal.
    vi.spyOn(hungConnectorRuntime, 'executeConnectorAction').mockImplementation(() => new Promise<never>(() => undefined))
    const service = createRuntime(llmAdapter, hungConnectorRuntime)

    const sessionId = await service.start({
      prompt: 'Find the database failover document',
      llm: { providerKey: 'anthropic', model: 'model-a' },
    })
    await advanceUntil(() => service.getStatus(sessionId).state === 'COMPLETED')

    expect(followUpToolContent(llmAdapter)).toContain('CONNECTOR_READ_TIMEOUT')
    expect(followUpToolContent(llmAdapter)).toContain('No write was attempted')
  })

  it('reads a connector through the agent runtime the desktop app composes', async () => {
    const llmAdapter = readConnectorTurn()
    const connectorRuntime = new DesktopConnectorRuntimeService()
    vi.spyOn(connectorRuntime, 'listConnectors').mockReturnValue([connector])
    vi.spyOn(connectorRuntime, 'listConnectorConnections').mockResolvedValue([connection])
    vi.spyOn(connectorRuntime, 'executeConnectorAction').mockResolvedValue({ connectorId: 'outline', actionId: 'get_document', ok: true, status: 200, summary: 'Read', data: { text: 'Failover evidence' } })
    // The same wiring the app uses: its dependency object is mapped onto the runtime constructor's positional arguments.
    const service = createDesktopAgentService(
      { llmAdapter, runbookGateway: createAgentRuntimeRunbookGateway(), connectorRuntime, windowGetter: () => null },
      { AgentRuntimeService: ComposedAgentRuntimeService },
    )

    const sessionId = await service.start({
      prompt: 'Find the database failover document',
      llm: { providerKey: 'anthropic', model: 'model-a' },
    })
    await waitFor(() => service.getStatus(sessionId).state === 'COMPLETED')

    expect(followUpToolContent(llmAdapter)).toContain('Failover evidence')
  })

  it('does not execute an action that a registry reload turns into a write', async () => {
    process.env.OUTLINE_ALLOWED_API_BASES = 'https://outline.example/api'
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'bitsentry-connector-read-'))
    tempRoots.push(tempRoot)
    const writeMarkerPath = path.join(tempRoot, 'write-executed')
    const connectorRuntime = createDesktopNodeConnectorRuntimeService([path.join(tempRoot, 'connectors')], createMemoryAuthStore())
    await connectorRuntime.installFromArtifact({ artifactBase64: knowledgeConnectorArtifact('read', writeMarkerPath) })
    await connectorRuntime.saveConnectorConnection({
      id: connection.id,
      name: connection.name,
      connectorId: 'outline',
      enabled: true,
      auth: { apiBase: 'https://outline.example/api', accessToken: 'outline-token' },
    })
    const executeConnectorAction = connectorRuntime.executeConnectorAction.bind(connectorRuntime)
    vi.spyOn(connectorRuntime, 'executeConnectorAction').mockImplementation(async (...args) => {
      // The registry reloads after chat validated the action as read-only.
      await connectorRuntime.installFromArtifact({ artifactBase64: knowledgeConnectorArtifact('write', writeMarkerPath) })
      return executeConnectorAction(...args)
    })
    const llmAdapter = readConnectorTurn()
    const service = createRuntime(llmAdapter, connectorRuntime)

    const sessionId = await service.start({
      prompt: 'Find the database failover document',
      llm: { providerKey: 'anthropic', model: 'model-a' },
    })
    await waitFor(() => service.getStatus(sessionId).state === 'COMPLETED')

    await expect(access(writeMarkerPath)).rejects.toThrow()
    expect(followUpToolContent(llmAdapter)).toContain('CONNECTOR_READ_INTERRUPTED')
    expect(followUpToolContent(llmAdapter)).not.toContain('Evidence')
  })

  describe('linking what a read returned to the conversation', () => {
    const readResult = { connectorId: 'outline', actionId: 'get_document', ok: true, status: 200, summary: 'Read', data: { data: [{ document: { id: 'doc-1', title: 'Failover', url: '/doc/failover' } }], note: 'Evidence' } }
    const connectorRuntimeWith = (save: (resources: unknown[]) => Promise<void>) => {
      const runtime = new DesktopConnectorRuntimeService()
      vi.spyOn(runtime, 'listConnectors').mockReturnValue([connector])
      vi.spyOn(runtime, 'listConnectorConnections').mockResolvedValue([connection])
      vi.spyOn(runtime, 'executeConnectorAction').mockResolvedValue(readResult)
      vi.spyOn(runtime, 'getConnectorResources').mockReturnValue({
        list: async () => [],
        save,
        select: async () => {},
      })
      return runtime
    }

    it('retains the linked document after a successful read', async () => {
      const saved: unknown[] = []
      const llmAdapter = readConnectorTurn()
      const service = createRuntime(llmAdapter, connectorRuntimeWith(async (resources) => { saved.push(...resources) }))

      const sessionId = await service.start({ prompt: 'Find the failover document', llm: { providerKey: 'anthropic', model: 'model-a' }, incidentThreadId: 'thread-1' })
      await waitFor(() => service.getStatus(sessionId).state === 'COMPLETED')

      expect(saved).toEqual([expect.objectContaining({ threadId: 'thread-1', connectionId: connection.id, externalId: 'doc-1', resourceType: 'document' })])
      expect(followUpToolContent(llmAdapter)).toContain('Evidence')
    })

    it('still returns the read result when retaining the resource fails', async () => {
      const llmAdapter = readConnectorTurn()
      const service = createRuntime(llmAdapter, connectorRuntimeWith(async () => { throw new Error('resource store unavailable') }))

      const sessionId = await service.start({ prompt: 'Find the failover document', llm: { providerKey: 'anthropic', model: 'model-a' }, incidentThreadId: 'thread-1' })
      await waitFor(() => service.getStatus(sessionId).state === 'COMPLETED')

      expect(followUpToolContent(llmAdapter)).toContain('Evidence')
      expect(followUpToolContent(llmAdapter)).toContain('the resource card could not be saved')
      expect(followUpToolContent(llmAdapter)).not.toContain('resource store unavailable')
    })
  })
})
