import type { JsonInputObject, JsonObject } from "../src/shared/json";
import { describe, expect, it, vi } from 'vitest'
import { ConnectorOperationService, remoteWriteOutcome, type ConnectorWriteRuntime } from '../src/features/connectors/connector-operations'
import { StoredConnectorOperations } from '../src/features/connectors/connector-operation-store'
import type { DesktopConnectorStoredAuthRecord } from '../src/features/connectors/desktop-connector-auth-store'
import { itopTicketMappingSchema } from '../src/features/connectors/itop-ticket-mapping'

function memoryStore() {
  const records = new Map<string, DesktopConnectorStoredAuthRecord>()
  return new StoredConnectorOperations({ get: async (id) => records.get(id) ?? {}, set: async (id, value) => { records.set(id, value); return value }, clear: async (id) => { records.delete(id) } })
}

function setup() {
  const store = memoryStore()
  const remote = { documents: [] as Array<{ id: string; title: string }>, reads: [] as string[] }
  const execute = vi.fn<ConnectorWriteRuntime['execute']>(async (request) => {
    const document = { id: 'remote-document', title: String(request.input.title ?? '') }
    remote.documents.push(document)
    return { connectorId: 'outline', actionId: request.actionId, ok: true, status: 200, summary: 'ok', data: document }
  })
  const read = vi.fn<ConnectorWriteRuntime['read']>(async (request) => {
    const id = String(request.input.id)
    remote.reads.push(id)
    const document = remote.documents.find((row) => row.id === id)
    if (document === undefined) {
      return { connectorId: 'outline', actionId: request.actionId, ok: false, status: 404, summary: 'not found' }
    }
    return { connectorId: 'outline', actionId: request.actionId, ok: true, status: 200, summary: 'ok', data: document }
  })
  const runtime: ConnectorWriteRuntime = {
    connection: { id: '11111111-1111-4111-8111-111111111111', name: 'Knowledge', connectorId: 'outline', target: 'https://outline.example/api', enabled: true, authMode: 'token', availability: 'configured', actions: [] },
    connector: { id: 'outline', name: 'Outline', version: '1.0.0', description: 'Documents', type: 'data_source', auth: { fields: [] }, actions: [{ id: 'create_document', title: 'Create', description: 'Create', riskLevel: 'write', fields: [{ key: 'title', label: 'Title', type: 'string', required: true }] }, { id: 'get_document', title: 'Read', description: 'Read', riskLevel: 'read', fields: [{ key: 'id', label: 'ID', type: 'string', required: true }] }] }, execute,
    read,
  }
  const service = new ConnectorOperationService(store, async () => runtime)
  const propose = () => service.propose('thread', { connectionId: runtime.connection.id, actionId: 'create_document', input: { title: 'Exact approved title' } })
  return { service, propose, execute, read, runtime, store, remote }
}
describe('durable connector approval boundary', () => {
  it('deduplicates repeated submissions across reconnects by returning the existing result', async () => {
    const { service, propose, runtime, store, remote } = setup()
    const proposals = await Promise.all([propose(), propose(), propose()])
    expect(new Set(proposals.map((row) => row.id)).size).toBe(1)
    expect(await service.list('thread')).toHaveLength(1)
    const approved = await Promise.all(proposals.map((row) => service.approve('thread', row.id, false)))
    expect(approved.map((row) => row.status)).toEqual(['succeeded', 'succeeded', 'succeeded'])
    expect(remote.documents).toEqual([{ id: 'remote-document', title: 'Exact approved title' }])
    const reconnected = new ConnectorOperationService(store, async () => runtime)
    const repeated = await reconnected.propose('thread', { connectionId: runtime.connection.id, actionId: 'create_document', input: { title: 'Exact approved title' } })
    expect(repeated).toMatchObject({ id: proposals[0].id, status: 'succeeded' })
    expect(remote.documents).toEqual([{ id: 'remote-document', title: 'Exact approved title' }])
  })
  it('creates a fresh preview after the saved connection revision changes', async () => {
    const { propose, runtime, remote } = setup()
    const oldPreview = await propose()
    runtime.connection.revision = 'saved-again'
    const refreshed = await propose()
    expect(refreshed.id).not.toBe(oldPreview.id)
    expect(refreshed).toMatchObject({ status: 'proposed', connectionRevision: 'saved-again' })
    expect(remote.documents).toEqual([])
  })
  it('recovers abandoned executions only after explicit inspection and makes repeats deliberate', async () => {
    const { service, propose, store, remote } = setup()
    const proposal = await propose()
    await store.transition(proposal.id, 'proposed', { status: 'executing', updatedAt: new Date(Date.now() - 180_000).toISOString() })
    expect((await service.list('thread'))[0].status).toBe('uncertain')
    await expect(service.renew('thread', proposal.id)).rejects.toThrow()
    await expect(service.reconcile('thread', proposal.id, false, false)).rejects.toThrow()
    expect((await service.reconcile('thread', proposal.id, false, true)).status).toBe('failed')
    const next = await service.renew('thread', proposal.id)
    expect(next.id).not.toBe(proposal.id)
    expect((await service.renew('thread', proposal.id)).id).toBe(next.id)
    expect(remote.documents).toEqual([])
  })

  it('keeps an uncertain result visible and verifies the remote resource with a read before recovery', async () => {
    const { service, propose, execute, remote } = setup()
    execute.mockImplementation(async (request) => {
      remote.documents.push({ id: 'remote-document', title: String(request.input.title) })
      throw new Error('transport disconnected after the remote write')
    })
    const proposal = await propose()
    const uncertain = await service.approve('thread', proposal.id, false)
    expect(uncertain).toMatchObject({ status: 'uncertain', message: expect.stringContaining('inspect it before retrying') })
    expect(await service.list('thread')).toMatchObject([{ id: proposal.id, status: 'uncertain' }])
    const repeated = await propose()
    expect(repeated).toMatchObject({ id: proposal.id, status: 'uncertain' })
    const reconciled = await service.reconcile('thread', proposal.id, true, true, 'remote-document')
    expect(reconciled).toMatchObject({ status: 'reconciled', result: { id: 'remote-document', title: 'Exact approved title' } })
    expect(remote.reads).toEqual(['remote-document'])
    expect(remote.documents).toEqual([{ id: 'remote-document', title: 'Exact approved title' }])
  })

  it('does not allow reconciliation while the original write is still running, and keeps it uncertain after a late answer', async () => {
    const { service, propose, execute, runtime, store, remote } = setup()
    const reconnected = new ConnectorOperationService(store, async () => runtime)
    type ExecutionResult = Awaited<ReturnType<ConnectorWriteRuntime['execute']>>
    let finishWrite!: (result: ExecutionResult) => void
    let announceStart!: () => void
    const started = new Promise<void>((resolve) => { announceStart = resolve })
    const pendingWrite = new Promise<ExecutionResult>((resolve) => { finishWrite = resolve })
    execute.mockImplementation(async (request) => {
      announceStart()
      const result = await pendingWrite
      if (result.ok) remote.documents.push({ id: 'remote-document', title: String(request.input.title) })
      return result
    })
    const proposal = await propose()
    const approval = service.approve('thread', proposal.id, false)
    try {
      await started
      const now = Date.now()
      vi.useFakeTimers()
      vi.setSystemTime(now + 121_000)
      expect(await service.list('thread')).toMatchObject([{ id: proposal.id, status: 'uncertain', message: expect.stringContaining('still running') }])
      await expect(reconnected.reconcile('thread', proposal.id, false, true)).rejects.toThrow(/still running/i)
      finishWrite({ connectorId: 'outline', actionId: 'create_document', ok: true, status: 200, summary: 'ok', data: { id: 'remote-document' } })
      // Ownership was lost when the write was marked uncertain, so a late answer cannot turn it into a success.
      expect(await approval).toMatchObject({ status: 'uncertain' })
      expect(remote.documents).toEqual([{ id: 'remote-document', title: 'Exact approved title' }])
    } finally {
      finishWrite({ connectorId: 'outline', actionId: 'create_document', ok: true, status: 200, summary: 'ok', data: { id: 'remote-document' } })
      vi.useRealTimers()
      await approval.catch(() => {})
    }
  })

  it('persists a preview without executing and executes exact content once under concurrent approval', async () => {
    const { service, propose, remote } = setup()
    const proposal = await propose()
    expect(remote.documents).toEqual([])
    expect(await service.list('thread')).toHaveLength(1)
    const approvals = await Promise.all([service.approve('thread', proposal.id, false), service.approve('thread', proposal.id, false)])
    expect(approvals.map((row) => row.status)).toEqual(['succeeded', 'succeeded'])
    expect(remote.documents).toEqual([{ id: 'remote-document', title: 'Exact approved title' }])
    expect((await service.approve('thread', proposal.id, false)).status).toBe('succeeded')
    expect(remote.documents).toEqual([{ id: 'remote-document', title: 'Exact approved title' }])
  })
  it('rejects a proposal from another thread and a changed remote target', async () => {
    const { service, propose, runtime, remote } = setup()
    const proposal = await propose()
    await expect(service.approve('other', proposal.id, false)).rejects.toThrow()
    runtime.connection.target = 'https://another.example/api'
    await expect(service.approve('thread', proposal.id, false)).rejects.toThrow('Connection changed')
    expect(remote.documents).toEqual([])
  })
  it('retains an uncertain outcome without automatic retry after a transport failure', async () => {
    const { service, propose, execute, remote } = setup()
    const proposal = await propose()
    execute.mockImplementation(async (request) => {
      remote.documents.push({ id: 'remote-document', title: String(request.input.title) })
      throw new Error('secret credential')
    })
    const result = await service.approve('thread', proposal.id, false)
    expect(result.status).toBe('uncertain')
    expect(JSON.stringify(result)).not.toContain('secret credential')
    await service.approve('thread', proposal.id, false)
    expect(remote.documents).toEqual([{ id: 'remote-document', title: 'Exact approved title' }])
  })
  it('never executes a rejected proposal', async () => {
    const { service, propose, remote } = setup()
    const proposal = await propose()
    await service.cancel('thread', proposal.id)
    expect((await service.approve('thread', proposal.id, true)).status).toBe('cancelled')
    expect(remote.documents).toEqual([])
  })
  it('proposes the same content again once the earlier proposal was rejected or failed', async () => {
    const { service, propose, execute, remote } = setup()
    const rejected = await propose()
    await service.cancel('thread', rejected.id)

    const retries = await Promise.all([propose(), propose(), propose()])
    expect(new Set(retries.map((row) => row.id))).toEqual(new Set([retries[0].id]))
    expect(retries[0]).toMatchObject({ status: 'proposed' })
    expect(retries[0].id).not.toBe(rejected.id)

    execute.mockResolvedValueOnce({ connectorId: 'outline', actionId: 'create_document', ok: false, status: 422, summary: 'refused' })
    expect((await service.approve('thread', retries[0].id, false)).status).toBe('failed')
    const afterFailure = await propose()
    expect(afterFailure).toMatchObject({ status: 'proposed' })
    expect(new Set([rejected.id, retries[0].id, afterFailure.id]).size).toBe(3)
    expect(remote.documents).toEqual([])
  })
  it('labels a document write as public', async () => {
    const { propose } = setup()
    expect((await propose()).publicUpdate).toBe(true)
  })
  it('refuses to approve after the connector was updated, without executing', async () => {
    const { service, propose, runtime, remote } = setup()
    const proposal = await propose()
    runtime.connector.version = '2.0.0'
    await expect(service.approve('thread', proposal.id, false)).rejects.toThrow('Connector changed. Create a new preview.')
    expect(remote.documents).toEqual([])
    expect((await service.list('thread'))[0]?.status).toBe('proposed')
  })
  it('refuses to approve after the connection was edited on the same target, without executing', async () => {
    const { service, propose, runtime, remote } = setup()
    const proposal = await propose()
    runtime.connection.revision = 'saved-again'
    await expect(service.approve('thread', proposal.id, false)).rejects.toThrow('Connection changed. Create a new preview.')
    expect(remote.documents).toEqual([])
    expect((await service.list('thread'))[0]?.status).toBe('proposed')
  })
})

const noRequiredFields = { create: [], acknowledge: [], assign: [], internal_log: [], public_log: [], resolve: [], close: [] }
const itopId = '22222222-2222-4222-8222-222222222222'
const fieldTypeOf = (key: string) => {
  if (key === 'id') return 'number' as const
  return key === 'fields' ? 'json' as const : 'string' as const
}
const fieldsOf = (...keys: string[]) => keys.map((key) => ({ key, label: key, type: fieldTypeOf(key), required: ['id', 'stimulus'].includes(key) }))

function itopSetup() {
  // A fake iTop: it holds one ticket's state and records every write it receives.
  const remote = { status: 'resolved', readable: true, writes: [] as unknown[] }
  const mapping = itopTicketMappingSchema.parse({
    className: 'UserRequest', fields: { title: 'title' }, requiredFields: noRequiredFields,
    stimuli: { assign: { stimulus: 'ev_assign', from: ['new'] }, close: { stimulus: 'ev_close', from: ['resolved'] } },
  })
  const runtime: ConnectorWriteRuntime = {
    connection: { id: itopId, name: 'Itop Bitsentry', connectorId: 'itop', target: 'https://itop.example', enabled: true, authMode: 'token', availability: 'configured', actions: [], ticketMapping: mapping, revision: 'saved-once' },
    connector: {
      id: 'itop', name: 'iTop', version: '1.0.0', description: 'Tickets', type: 'data_source', auth: { fields: [] },
      actions: [
        { id: 'apply_stimulus', title: 'Transition', description: 'Transition', riskLevel: 'write', fields: fieldsOf('class', 'id', 'stimulus', 'fields', 'outputFields', 'comment') },
        { id: 'update_object', title: 'Update', description: 'Update', riskLevel: 'write', fields: fieldsOf('class', 'id', 'fields', 'outputFields', 'comment') },
        { id: 'create_object', title: 'Create', description: 'Create', riskLevel: 'write', fields: fieldsOf('class', 'fields', 'outputFields', 'comment') },
        { id: 'get_object', title: 'Read', description: 'Read', riskLevel: 'read', fields: fieldsOf('class', 'id', 'outputFields') },
      ],
    },
    execute: vi.fn(async (request) => { remote.writes.push(request); return { ok: true, status: 200, data: { code: 0 } } }),
    read: vi.fn(async () => {
      if (remote.readable) {
        return {
          ok: true,
          status: 200,
          data: {
            code: 0,
            objects: {
              'UserRequest::12': { code: 0, fields: { status: remote.status } },
            },
          },
        };
      }
      return { ok: false, status: 502 };
    }),
  } satisfies ConnectorWriteRuntime
  const service = new ConnectorOperationService(memoryStore(), async () => runtime)
  const proposeClose = () => service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'UserRequest', id: 12, stimulus: 'ev_close' } }, { ticketOperation: 'close' })
  return { remote, runtime, service, mapping, proposeClose }
}

describe('iTop write approval re-checks what may have changed since the preview', () => {
  it('needs an explicit close request, then writes once from an allowed state', async () => {
    const { remote, service, proposeClose } = itopSetup()
    const proposal = await proposeClose()
    expect(proposal).toMatchObject({ requiresCloseRequest: true, publicUpdate: false, connectorVersion: '1.0.0', connectionRevision: 'saved-once' })

    await expect(service.approve('thread', proposal.id, false)).rejects.toThrow('explicit engineer request')
    expect(remote.writes).toEqual([])

    expect((await service.approve('thread', proposal.id, true)).status).toBe('succeeded')
    expect(remote.writes).toHaveLength(1)
    expect(remote.writes[0]).toMatchObject({ actionId: 'apply_stimulus', input: { id: 12, stimulus: 'ev_close' } })
  })

  it('refuses when the ticket left the allowed state after the preview, and works again once it is back', async () => {
    const { remote, service, proposeClose } = itopSetup()
    const proposal = await proposeClose()
    remote.status = 'assigned'

    await expect(service.approve('thread', proposal.id, true)).rejects.toThrow('state "assigned"')
    expect(remote.writes).toEqual([])
    expect((await service.list('thread'))[0]?.status).toBe('proposed')

    remote.status = 'resolved'
    expect((await service.approve('thread', proposal.id, true)).status).toBe('succeeded')
    expect(remote.writes).toHaveLength(1)
  })

  it('refuses when the ticket state cannot be read', async () => {
    const { remote, service, proposeClose } = itopSetup()
    const proposal = await proposeClose()
    remote.readable = false

    await expect(service.approve('thread', proposal.id, true)).rejects.toThrow('Could not read the ticket state')
    expect(remote.writes).toEqual([])
  })

  it('refuses after the connection was edited on the same target', async () => {
    const { remote, runtime, service, proposeClose } = itopSetup()
    const proposal = await proposeClose()
    runtime.connection.revision = 'saved-twice'

    await expect(service.approve('thread', proposal.id, true)).rejects.toThrow('Connection changed. Create a new preview.')
    expect(remote.writes).toEqual([])
  })

  it('refuses after the connector was updated', async () => {
    const { remote, runtime, service, proposeClose } = itopSetup()
    const proposal = await proposeClose()
    runtime.connector.version = '1.1.0'

    await expect(service.approve('thread', proposal.id, true)).rejects.toThrow('Connector changed. Create a new preview.')
    expect(remote.writes).toEqual([])
  })

  it('refuses when the configured lifecycle changed after the preview', async () => {
    const { remote, runtime, service, mapping, proposeClose } = itopSetup()
    const proposal = await proposeClose()
    runtime.connection.ticketMapping = { ...mapping, stimuli: { ...mapping.stimuli, close: { stimulus: 'ev_finish', from: ['resolved'] } } }

    await expect(service.approve('thread', proposal.id, true)).rejects.toThrow('lifecycle transition is not configured')
    expect(remote.writes).toEqual([])
  })

  it('refuses a lifecycle proposal that does not come from a configured operation', async () => {
    const { service } = itopSetup()

    await expect(service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'UserRequest', id: 12, stimulus: 'ev_close' } })).rejects.toThrow('lifecycle transition is not configured')
    await expect(service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'UserRequest', id: 12, stimulus: 'ev_assign' } }, { ticketOperation: 'close' })).rejects.toThrow('lifecycle transition is not configured')
  })

  it('writes other iTop classes through the same connection and leaves their state checks to iTop', async () => {
    const { remote, service } = itopSetup()
    const caller = { first_name: 'itop', name: 'poc' }
    const proposals = [
      await service.propose('thread', { connectionId: itopId, actionId: 'create_object', input: { class: 'Incident', fields: { title: 'Disk full on db-2', org_id: { name: 'BitSentry' }, caller_id: caller, impact: '2', urgency: '3', origin: 'monitoring' } } }, { ticketOperation: 'create' }),
      await service.propose('thread', { connectionId: itopId, actionId: 'create_object', input: { class: 'Problem', fields: { title: 'Disks fill up', org_id: 313, caller_id: 14180 } } }),
      await service.propose('thread', { connectionId: itopId, actionId: 'update_object', input: { class: 'Organization', id: 3, fields: { name: 'Acme' } } }),
      await service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'Incident', id: 80083, stimulus: 'ev_assign' } }, { ticketOperation: 'assign' }),
      await service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'NormalChange', id: 7, stimulus: 'ev_assign' } }),
    ]
    remote.readable = false

    for (const proposal of proposals) await service.approve('thread', proposal.id, false)
    expect(remote.writes).toHaveLength(5)
  })

  it('needs an explicit close request for any stimulus that may close a ticket of a class the connection does not map', async () => {
    const { remote, service } = itopSetup()
    const stimuli = [{ class: 'NormalChange', stimulus: 'ev_finish' }, { class: 'Incident', stimulus: 'ev_autoclose' }, { class: 'Problem', stimulus: 'ev_dispatch' }]

    for (const input of stimuli) {
      const proposal = await service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { ...input, id: 7 } })
      expect(proposal.requiresCloseRequest).toBe(true)
      await expect(service.approve('thread', proposal.id, false)).rejects.toThrow('explicit engineer request')
    }
    expect(remote.writes).toEqual([])
  })

  it('needs an explicit close request when the mapping resolves and closes with the same stimulus', async () => {
    const { runtime, service } = itopSetup()
    runtime.connection.ticketMapping = itopTicketMappingSchema.parse({
      className: 'UserRequest', fields: { title: 'title' }, requiredFields: noRequiredFields,
      stimuli: { resolve: { stimulus: 'ev_close' }, close: { stimulus: 'ev_close' } },
    })

    const proposal = await service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'UserRequest', id: 12, stimulus: 'ev_close' } }, { ticketOperation: 'resolve' })

    expect(proposal.requiresCloseRequest).toBe(true)
  })

  it('counts the stock public log as public when the mapping renames its public log', async () => {
    const { runtime, service } = itopSetup()
    runtime.connection.ticketMapping = itopTicketMappingSchema.parse({ className: 'UserRequest', publicLogField: 'customer_log', fields: { title: 'title' }, requiredFields: noRequiredFields, stimuli: {} })
    const entry = { add_item: { message: 'Visible', format: 'text' } }

    for (const field of ['public_log', 'customer_log']) {
      const proposal = await service.propose('thread', { connectionId: itopId, actionId: 'update_object', input: { class: 'UserRequest', id: 12, fields: { [field]: entry } } })
      expect(proposal.publicUpdate).toBe(true)
    }
  })

  it('applies the mapped class rules to any spelling of its name and refuses the parent Ticket class', async () => {
    const { service } = itopSetup()

    await expect(service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'userrequest', id: 12, stimulus: 'ev_resolve' } })).rejects.toThrow('lifecycle transition is not configured')
    await expect(service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'Ticket', id: 12, stimulus: 'ev_resolve' } })).rejects.toThrow('not Ticket')
    await expect(service.propose('thread', { connectionId: itopId, actionId: 'update_object', input: { class: 'Ticket', id: 12, fields: { title: 'x' } } })).rejects.toThrow('not Ticket')
  })

  it('keeps status edits, mismatched ticket operations and unrequested closes refused on classes the connection does not map', async () => {
    const { remote, service } = itopSetup()

    await expect(service.propose('thread', { connectionId: itopId, actionId: 'update_object', input: { class: 'Incident', id: 80083, fields: { status: 'closed' } } })).rejects.toThrow('configured lifecycle operation')
    await expect(service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'Incident', id: 80083, stimulus: 'ev_close' } }, { ticketOperation: 'assign' })).rejects.toThrow('lifecycle transition is not configured')
    const close = await service.propose('thread', { connectionId: itopId, actionId: 'apply_stimulus', input: { class: 'Incident', id: 80083, stimulus: 'ev_close' } })
    expect(close.requiresCloseRequest).toBe(true)
    await expect(service.approve('thread', close.id, false)).rejects.toThrow('explicit engineer request')
    expect(remote.writes).toEqual([])
  })

  it('labels a public log update as public and writes it without a state check', async () => {
    const { remote, service } = itopSetup()
    const proposal = await service.propose('thread', { connectionId: itopId, actionId: 'update_object', input: { class: 'UserRequest', id: 12, fields: { public_log: { add_item: { message: 'Investigating', format: 'text' } } } } }, { ticketOperation: 'public_log' })
    remote.readable = false

    expect(proposal.publicUpdate).toBe(true)
    expect((await service.approve('thread', proposal.id, false)).status).toBe('succeeded')
    expect(remote.writes).toHaveLength(1)
  })

  it.each([
    ['the common status name', 'status', 'status'],
    ['the configured state attribute', 'state', 'state'],
  ])('never proposes a direct change to %s', async (_label, statusField, attribute) => {
    const { runtime, mapping, service } = itopSetup()
    runtime.connection.ticketMapping = { ...mapping, statusField }
    const closeDirectly = (fields: JsonObject, ticketOperation: 'internal_log' | 'public_log') =>
      service.propose('thread', { connectionId: itopId, actionId: 'update_object', input: { class: 'UserRequest', id: 12, fields } }, { ticketOperation })

    await expect(closeDirectly({ [attribute]: 'closed' }, 'internal_log')).rejects.toThrow('configured lifecycle operation')
    await expect(closeDirectly({ [attribute]: 'closed', public_log: { add_item: { message: 'Done', format: 'text' } } }, 'public_log')).rejects.toThrow('configured lifecycle operation')
  })

  it('refuses an approval when the mapping now names the changed attribute as the ticket state', async () => {
    const { remote, runtime, mapping, service } = itopSetup()
    // `state` is an ordinary mapped field when the preview is made, and becomes the ticket state attribute afterwards.
    runtime.connection.ticketMapping = { ...mapping, fields: { ...mapping.fields, state: 'state' } }
    const proposal = await service.propose('thread', { connectionId: itopId, actionId: 'update_object', input: { class: 'UserRequest', id: 12, fields: { state: 'closed' } } }, { ticketOperation: 'internal_log' })
    runtime.connection.ticketMapping = { ...mapping, fields: { ...mapping.fields, state: 'state' }, statusField: 'state' }

    await expect(service.approve('thread', proposal.id, false)).rejects.toThrow('configured lifecycle operation')
    expect(remote.writes).toEqual([])
  })

  it('does not write a proposal that already left the proposed state', async () => {
    const { remote, service, proposeClose } = itopSetup()
    const proposal = await proposeClose()
    await service.cancel('thread', proposal.id)

    expect((await service.approve('thread', proposal.id, true)).status).toBe('cancelled')
    expect(remote.writes).toEqual([])
  })
})

it.each([[401, 'failed', 'credentials_rejected'], [409, 'failed', 'stale_resource'], [422, 'failed', 'remote_rejected'], [503, 'uncertain', expect.stringContaining('Inspect the remote resource')]])('records remote status %s without retrying', async (status, expected, message) => {
  const { service, propose, runtime } = setup()
  const received: JsonInputObject[] = []
  runtime.execute = async (request) => {
    received.push(request.input)
    return { connectorId: 'outline', actionId: 'create_document', ok: false, status, summary: 'rejected' }
  }
  const proposal = await propose()
  expect(await service.approve('thread', proposal.id, false)).toMatchObject({ status: expected, message })
  await service.approve('thread', proposal.id, false)
  expect(received).toEqual([{ title: 'Exact approved title' }])
})
describe('iTop code 100 on a ticket create', () => {
  const outcome = (message: string | undefined, { actionId = 'create_object', code = 100, status = 404 } = {}) => remoteWriteOutcome(
    { connectorId: 'itop', actionId, ok: false, status, summary: 'iTop object not found', data: { code, category: 'not_found', ...(message === undefined ? {} : { message }) } },
    { connectorId: 'itop', actionId, input: { class: 'UserRequest', fields: { title: 'VPN is down', caller_id: { name: 'Nobody' }, contacts_list: [] } } },
  )

  it.each([
    'Error: caller_id: No item found with criteria: name: Nobody (Nobody)',
    'Error: caller_id: No item found for query: SELECT Person WHERE name="Nobody"',
    'Error: caller_id: Several items found (2) with criteria: name: Nobody (Nobody)',
    'Error: caller_id: Invalid object Person::999999',
    'Error: contacts_list: contact_id: No item found with criteria: name: Nobody (Nobody)',
  ])('fails when iTop could not resolve a submitted field: %s', (message) => {
    expect(outcome(message)).toMatchObject({ status: 'failed', message: 'refused_before_write', result: { message } })
  })

  it.each([
    ['no reason', undefined],
    ['an error that can follow the save', 'Error: Failed to issue SQL query'],
    ['a field that was not submitted', 'Error: agent_id: No item found with criteria: name: Nobody (Nobody)'],
    ['the same words inside another error', 'Error: Trigger failed: caller_id: No item found with criteria: name: Nobody (Nobody)'],
    ['a plain Not found', 'Not found'],
  ])('stays uncertain for %s', (_case, message) => {
    expect(outcome(message)).toMatchObject({ status: 'uncertain' })
  })

  it('stays uncertain when the same words come without iTop code 100', () => {
    expect(outcome('Error: caller_id: No item found with criteria: name: Nobody (Nobody)', { code: 0, status: 502 })).toMatchObject({ status: 'uncertain' })
  })
})

it('keeps reconciliation uncertain when a read returns a different resource', async () => {
  const { service, propose, read, runtime, store } = setup()
  const proposal = await propose()
  await store.transition(proposal.id, 'proposed', { status: 'uncertain', updatedAt: new Date().toISOString() })
  runtime.connector.actions.push({ id: 'get_document', title: 'Read', description: 'Read', riskLevel: 'read', fields: [] })
  read.mockResolvedValue({ connectorId: 'outline', actionId: 'get_document', ok: true, status: 200, summary: 'ok', data: { id: 'wrong', title: 'Wrong', url: '/doc/wrong' } })
  await expect(service.reconcile('thread', proposal.id, true, true, 'expected')).rejects.toThrow('exact remote resource')
  expect((await service.list('thread'))[0].status).toBe('uncertain')
})

it('refuses to propose an Outline update that does not name the revision that was read, and proposes it once it does', async () => {
  const { service, runtime } = setup()
  runtime.connector.actions.push({ id: 'update_document', title: 'Update', description: 'Update', riskLevel: 'write', fields: [
    { key: 'id', label: 'ID', type: 'string', required: true }, { key: 'text', label: 'Text', type: 'string', required: true },
    { key: 'lastRevision', label: 'Expected revision', type: 'number', required: false },
  ] })
  const update = (input: JsonObject) => service.propose('thread', { connectionId: runtime.connection.id, actionId: 'update_document', input })

  await expect(update({ id: 'doc', text: 'New text' })).rejects.toThrow('revision')
  expect(await service.list('thread')).toEqual([])
  await expect(update({ id: 'doc', text: 'New text', lastRevision: 4 })).resolves.toMatchObject({ status: 'proposed', input: { lastRevision: 4 } })
})

it('enforces ticket mappings again at the approval boundary for generic writes', async () => {
  const { service, remote, runtime } = setup()
  runtime.connection.connectorId = 'itop'
  runtime.connection.ticketMapping = {
    className: 'UserRequest', referenceField: 'ref', titleField: 'title', internalLogField: 'private_log', publicLogField: 'public_log',
    statusField: 'status', solvedStates: ['resolved', 'closed'], fields: { title: 'title', caller: 'caller_id' }, defaults: {},
    requiredFields: { create: ['title', 'caller'], acknowledge: [], assign: [], internal_log: [], public_log: [], resolve: [], close: [] }, stimuli: {},
  }
  runtime.connector.id = 'itop'
  runtime.connector.actions = [{ id: 'create_object', title: 'Create', description: 'Create', riskLevel: 'write', fields: [{ key: 'class', label: 'Class', type: 'string', required: true }, { key: 'fields', label: 'Fields', type: 'json', required: true }] }]
  const request = { connectionId: runtime.connection.id, actionId: 'create_object', input: { class: 'UserRequest', fields: { title: 'Outage' } } }
  await expect(service.propose('thread', request)).rejects.toThrow('caller')
  const proposal = await service.propose('thread', { ...request, input: { ...request.input, fields: { title: 'Outage', caller_id: 42 } } })
  runtime.connection.ticketMapping.requiredFields.create.push('organization')
  await expect(service.approve('thread', proposal.id, false)).rejects.toThrow('organization')
  expect(remote.documents).toEqual([])
})

it('does not expire an execution using an observation made before its latest update', async () => {
  const { propose, store } = setup()
  const proposal = await propose()
  const before = '2026-09-26T11:00:00.000Z'
  const after = '2026-09-26T11:01:00.000Z'
  await store.transition(proposal.id, 'proposed', { status: 'executing', updatedAt: before })
  await store.transition(proposal.id, 'executing', { status: 'executing', updatedAt: after })
  expect(await store.transition(proposal.id, 'executing', { status: 'uncertain', updatedAt: after }, before)).toBe(false)
  expect((await store.get(proposal.id))?.status).toBe('executing')
})
