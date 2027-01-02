import type { JsonObject } from "../src/shared/json";
import { describe, expect, it } from 'vitest'
import { draftOutlinePostmortem, readSelectedKnowledge, knowledgeReferences, searchKnowledge, knowledgeSearchSchema } from '../src/features/agent-runtime/knowledge-tools'
import type { ConnectorActionInput } from '../src/features/agent-runtime/connector-tools'
import { executeHostTool } from '../src/features/agent-runtime/host-tools'
import { itopTicketMappingSchema } from '../src/features/connectors/itop-ticket-mapping'
import type { DesktopConnectorDescriptor } from '../src/features/connectors'
import type { ConnectorResource } from '../src/features/connectors/connector-resources'
import { hostToolContext } from "./hostToolContext"
const source: ConnectorResource = { threadId: 'thread', connectionId: '11111111-1111-4111-8111-111111111111', connectionName: 'Knowledge', resourceType: 'document', externalId: 'doc', title: 'Evidence', url: 'https://outline.example/doc/evidence', state: {}, observedAt: '2026-09-26T00:00:00.000Z', selected: true }
describe('knowledge to runbook evidence boundaries', () => {
  const runbookContext = (description: string) => hostToolContext(({
    session: { id: 'session', incidentThreadId: 'thread' },
    connectorConnections: { listResources: async () => [{ ...source, selected: true }] },
    gateway: { start: async () => { throw new Error('run started') }, listExecutable: async () => [{ id: 'runbook', title: 'Check', description, actions: [] }] },
  }))

  it('blocks model execution of a runbook that was created from selected knowledge', async () => {
    const context = runbookContext('Check the failover.' + knowledgeReferences([source]))

    const result = await executeHostTool(context, 'execute_runbook', { runbookId: 'runbook' })

    expect(result?.error).toContain('engineer review')
    expect(result?.error).not.toContain('run started')
  })

  it('still runs an unrelated saved runbook while knowledge sources are selected', async () => {
    const context = runbookContext('Restart the worker.')

    const result = await executeHostTool(context, 'execute_runbook', { runbookId: 'runbook' })

    expect(result?.error).toContain('run started')
  })

  it('requires engineer-selected sources before retrieving knowledge', async () => {
    const context = hostToolContext({ connectorConnections: { listResources: async () => [] } })
    expect((await readSelectedKnowledge(context)).error).toContain('Select')
    expect(knowledgeReferences([source])).toContain(source.url)
  })
  it('reads a selected resource of another connector through the read action that connector declares', async () => {
    const entry: ConnectorResource = { ...source, connectionId: '33333333-3333-4333-8333-333333333333', connectionName: 'Timer', resourceType: 'time_entry', externalId: '42', title: 'Investigation', state: {}, selected: true }
    const timer = {
      id: 'third-party.time', name: 'Timer', version: '1', description: 'Time entries', type: 'data_source', auth: { fields: [] },
      metadata: { persistence: { configVersion: 1, destinationField: 'serviceUrl', configFields: [], resources: [{ type: 'time_entry', stateVersion: 1, readActionId: 'read_entry' }], eventChannels: [] } },
      actions: [{ id: 'read_entry', title: 'Read entry', description: 'Read entry', riskLevel: 'read', fields: [{ key: 'id', label: 'ID', type: 'number', required: true }] }],
    } satisfies DesktopConnectorDescriptor
    const reads: ConnectorActionInput[] = []
    const context = hostToolContext({
      session: { id: 'session', incidentThreadId: 'thread' },
      connectorRuntime: { listConnectors: () => [timer] },
      connectorConnections: {
        listResources: async () => [entry],
        list: async () => [{ id: entry.connectionId, name: 'Timer', connectorId: timer.id, enabled: true, authMode: 'token', availability: 'configured', target: 'https://timer.example.test', actions: timer.actions }],
        executeRead: async (request: ConnectorActionInput) => { reads.push(request); return { ok: true, status: 200, summary: 'ok', data: { seconds: 15 } } },
      },
    })

    const result = await readSelectedKnowledge(context)

    expect(result.error).toBeUndefined()
    expect(reads).toEqual([{ connectionId: entry.connectionId, actionId: 'read_entry', input: { id: 42 } }])
    expect(JSON.parse(String(result.output)).evidence[0].result.content).toContain('15')
  })
  it('proposes an unpublished postmortem with actual failed execution evidence and source references', async () => {
    const context = hostToolContext({
      session: { incidentThreadId: 'thread' },
      connectorConnections: { listResources: async () => [source], list: async () => [{ id: source.connectionId, connectorId: 'outline', name: 'Knowledge', target: 'https://outline.example/api', availability: 'configured' }] },
      connectorRuntime: { listConnectors: () => [{ id: 'outline', actions: [{ id: 'create_document', riskLevel: 'write', fields: [...['collectionId', 'title', 'text'].map((key) => ({ key, label: key, type: 'string', required: true })), { key: 'publish', label: 'Publish', type: 'boolean', required: false }] }] }] },
      gateway: { getLatestForIncidentThread: async () => ({ executionId: 'execution', runbookId: 'runbook', runbookTitle: 'Diagnosis', status: 'failed', steps: [{ title: 'Check', type: 'shell', status: 'failed', exitCode: 1 }] }) },
    })
    const result = await draftOutlinePostmortem(context, { connectionId: source.connectionId, collectionId: 'collection', title: 'Postmortem', markdown: 'Draft findings' })
    expect(result.error).toBeUndefined()
    const proposal = JSON.parse(String(result.output))
    expect(proposal).toMatchObject({ status: 'preview', requiresApproval: true, input: { publish: false } })
    expect(proposal.input.text).toContain(source.url)
    expect(proposal.input.text).toContain('"status": "failed"')
  })
})

const itopConnection = '22222222-2222-4222-8222-222222222222'
const noRequiredFields = { create: [], acknowledge: [], assign: [], internal_log: [], public_log: [], resolve: [], close: [] }
const mappingWith = (overrides: JsonObject = {}) => itopTicketMappingSchema.parse({
  className: 'UserRequest', fields: { title: 'title', solution: 'solution', rootCause: 'root_cause' }, requiredFields: noRequiredFields, stimuli: {}, ...overrides,
})
const itopConnector: DesktopConnectorDescriptor = {
  id: 'itop', name: 'itop', version: '1.0.0', type: 'data_source', description: 'itop', auth: { fields: [] },
  actions: [{ id: 'list_objects', title: 'list_objects', description: 'list_objects', riskLevel: 'read', fields: ['class', 'query', 'outputFields', 'limit', 'page'].map((key) => ({ key, label: key, type: ['limit', 'page'].includes(key) ? 'number' as const : 'string' as const, required: false })) }],
}

/** Runs search_knowledge against a fake iTop connection and returns the query iTop received. */
async function search(query: string, mapping: ReturnType<typeof mappingWith>) {
  const reads: ConnectorActionInput[] = []
  const context = hostToolContext({
    session: { id: 'session', incidentThreadId: 'thread' },
    connectorRuntime: { listConnectors: () => [itopConnector] },
    connectorConnections: {
      list: async () => [{ id: itopConnection, name: 'Source', connectorId: 'itop', enabled: true, authMode: 'token', availability: 'configured', target: 'https://example.test', actions: [], ticketMapping: mapping }],
      executeRead: async (request: ConnectorActionInput) => { reads.push(request); return { ok: true, status: 200, data: {} } },
    },
  })
  await searchKnowledge(context, knowledgeSearchSchema.parse({ connectionId: itopConnection, query }))
  return String(reads[0]?.input.query)
}

describe('searching earlier ticket solutions', () => {
  it('only returns tickets in a solved state, with the text match grouped so the filter applies to all of it', async () => {
    const received = await search('logon failure', mappingWith())

    expect(received).toBe("SELECT UserRequest WHERE (title LIKE '%logon failure%' OR solution LIKE '%logon failure%' OR root_cause LIKE '%logon failure%') AND status IN ('resolved', 'closed')")
    expect(received).not.toContain("'new'")
  })

  it('uses the connection’s own status field and solved states', async () => {
    const received = await search('disk', mappingWith({ className: 'Incident', statusField: 'lifecycle', solvedStates: ['done', 'closed_ok'] }))

    expect(received).toContain("AND lifecycle IN ('done', 'closed_ok')")
    expect(received).toContain('SELECT Incident WHERE')
  })

  it('escapes quotes and backslashes in the search text and in the solved states', async () => {
    const received = await search("it's a\\path", mappingWith({ solvedStates: ["won't fix"] }))

    expect(received).toContain("LIKE '%it\\'s a\\\\path%'")
    expect(received).toContain("IN ('won\\'t fix')")
  })
})
