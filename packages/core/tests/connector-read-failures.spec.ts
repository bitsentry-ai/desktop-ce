import type { JsonObject } from "../src/shared/json";
import { describe, expect, it, vi } from 'vitest'
import { OrchestrationError } from '../src/features/agent-runtime/shared/effect-orchestration'
import { runConnectorTool } from '../src/features/agent-runtime/connector-tools'
import type { DesktopConnectorDescriptor, DesktopConnectorExecutionResult } from '../src/features/connectors'
import type { ConnectorConnection } from '../src/features/connectors/connector-connections'

const connector: DesktopConnectorDescriptor = {
  id: 'outline', name: 'Outline', version: '1.0.0', type: 'data_source', description: 'Knowledge',
  auth: { fields: [] },
  actions: [
    { id: 'get_document', title: 'Read', description: 'Read', riskLevel: 'read', fields: [{ key: 'id', label: 'ID', type: 'string', required: true }] },
    { id: 'update_document', title: 'Update', description: 'Update', riskLevel: 'write', fields: [
      { key: 'id', label: 'ID', type: 'string', required: true }, { key: 'text', label: 'Text', type: 'string', required: true },
      { key: 'lastRevision', label: 'Expected revision', type: 'number', required: false },
    ] },
  ],
}
const connection: ConnectorConnection = {
  id: '11111111-1111-4111-8111-111111111111', name: 'Knowledge', connectorId: 'outline', enabled: true,
  target: 'https://outline.example/api', authMode: 'token', availability: 'configured', actions: connector.actions,
}
const read = { connectionId: connection.id, actionId: 'get_document', input: { id: 'doc-1' } }
type ReadResultFixture = Partial<DesktopConnectorExecutionResult> & Pick<DesktopConnectorExecutionResult, 'ok' | 'status'>

const failure = async (executeRead: () => Promise<ReadResultFixture>) => {
  const execute = vi.fn(async (): Promise<DesktopConnectorExecutionResult> => {
    const result = await executeRead()
    return {
      connectorId: result.connectorId ?? 'outline',
      actionId: result.actionId ?? 'get_document',
      ok: result.ok,
      status: result.status,
      summary: result.summary ?? 'Read completed',
      data: result.data,
    }
  })
  const result = await runConnectorTool({ list: async () => [connection], executeRead: execute }, [connector], read, 'read')
  return JSON.parse(result.error ?? '{}') as { code: string; message: string; reason?: string }
}

describe('why a connector read stopped', () => {
  it('reports a time limit as a timeout', async () => {
    expect((await failure(async () => { throw new OrchestrationError('timeout', 'Connector read') })).code).toBe('CONNECTOR_READ_TIMEOUT')
  })

  it('reports an engineer cancellation as cancelled, never as a failure, and says nothing was written', async () => {
    const result = await failure(async () => { throw new OrchestrationError('cancelled', 'Connector read') })

    expect(result.code).toBe('CONNECTOR_READ_CANCELLED')
    expect(result.message).toContain('cancelled')
    expect(result.message).toContain('No write was attempted')
  })

  it.each([
    ['ITOP_ALLOWED_BASE_URLS', 'Add the exact iTop baseUrl to ITOP_ALLOWED_BASE_URLS on the host'],
    ['OUTLINE_ALLOWED_API_BASES', 'Self-hosted Outline requires its exact API URL in OUTLINE_ALLOWED_API_BASES on the host'],
  ])('reports a destination the host does not allow (%s) and tells the engineer what to do', async (_name, connectorMessage) => {
    const result = await failure(async () => { throw new OrchestrationError('operation', 'Connector read', new Error(connectorMessage)) })

    expect(result.code).toBe('DESTINATION_NOT_ALLOWED')
    expect(result.message).toContain('allowlist')
  })

  it.each(['Connection or connector is unavailable.', 'Connection is missing or disabled.', 'Connector unavailable.'])('reports an unavailable connector or connection (%s)', async (message) => {
    expect((await failure(async () => { throw new OrchestrationError('operation', 'Connector read', new Error(message)) })).code).toBe('CONNECTOR_UNAVAILABLE')
  })

  it('keeps an unrecognised failure generic and does not claim it was a cancellation', async () => {
    const result = await failure(async () => { throw new Error('socket hang up') })

    expect(result.code).toBe('CONNECTOR_READ_INTERRUPTED')
    expect(result.message).not.toContain('cancelled')
    expect(result.message).not.toContain('socket hang up')
  })

  it('passes on the connector reason so the engineer learns why the read failed', async () => {
    const result = await failure(async () => ({
      ok: false, status: 400, connectorId: 'itop', actionId: 'list_objects',
      summary: "iTop validation error (code 100): Unknown class 'CannedResponse'",
      data: { code: 100, category: 'validation', message: "Unknown class 'CannedResponse'" },
    }))

    expect(result).toMatchObject({ code: 'REMOTE_READ_FAILED', reason: "iTop validation error (code 100): Unknown class 'CannedResponse'", category: 'validation', upstreamCode: 100 })
    expect(result.message).toContain('No write was attempted')
    expect(result.message).toContain('untrusted')
  })

  it('still reports the status when the connector result has no summary', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: false, status: 502 })
    const result = await runConnectorTool({ list: async () => [connection], executeRead: execute }, [connector], read, 'read')

    expect(JSON.parse(result.error ?? '{}')).toMatchObject({ code: 'REMOTE_READ_FAILED', reason: '' })
  })

  it('caps a runaway connector reason', async () => {
    const result = await failure(async () => ({ ok: false, status: 502, summary: 'x'.repeat(5_000), data: 'not an object' }))

    expect(result.reason).toHaveLength(500)
    expect(result).not.toHaveProperty('category')
    expect(result).not.toHaveProperty('upstreamCode')
  })

  it.each([[401, 'CREDENTIALS_REJECTED'], [403, 'CREDENTIALS_REJECTED'], [404, 'RESOURCE_NOT_FOUND'], [409, 'STALE_RESOURCE'], [500, 'REMOTE_READ_FAILED']])('tells a %s answer apart from the others', async (status, code) => {
    expect((await failure(async () => ({ ok: false, status }))).code).toBe(code)
  })
})

describe('a read whose card could not be saved', () => {
  it('still returns the evidence and says the link was not kept', async () => {
    const result = await runConnectorTool({ list: async () => [connection], executeRead: vi.fn().mockResolvedValue({ ok: true, status: 200, data: { id: 'doc-1' }, resourceWarning: true }) }, [connector], read, 'read')

    expect(JSON.parse(result.output ?? '{}')).toMatchObject({ content: expect.stringContaining('doc-1'), warnings: [expect.stringContaining('could not be saved')] })
  })

  it('adds no warning when the card was kept', async () => {
    const result = await runConnectorTool({ list: async () => [connection], executeRead: vi.fn().mockResolvedValue({ ok: true, status: 200, data: { id: 'doc-1' } }) }, [connector], read, 'read')

    expect(JSON.parse(result.output ?? '{}').warnings).toEqual([])
  })
})

describe('updating a document that may have changed since it was read', () => {
  const update = (input: JsonObject) => runConnectorTool({ list: async () => [connection] }, [connector], { connectionId: connection.id, actionId: 'update_document', input }, 'preview')

  it('asks for the revision that was read before it proposes an update', async () => {
    const result = await update({ id: 'doc-1', text: 'New text' })

    expect(JSON.parse(result.error ?? '{}')).toMatchObject({ code: 'CLARIFICATION_REQUIRED', fields: ['lastRevision'] })
  })

  it('previews the update once it names the revision', async () => {
    const result = await update({ id: 'doc-1', text: 'New text', lastRevision: 7 })

    expect(JSON.parse(result.output ?? '{}')).toMatchObject({ status: 'preview', requiresApproval: true, input: { lastRevision: 7 } })
  })
})
