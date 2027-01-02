import type { JsonInputObject, JsonObject } from "../src/shared/json";
import { describe, expect, it } from 'vitest'
import { ticketOperation, ticketOperationToolSchema } from '../src/features/agent-runtime/ticket-tools'
import type { HostToolContext } from '../src/features/agent-runtime/host-tools'
import type { ConnectorActionInput } from '../src/features/agent-runtime/connector-tools'
import { itopTicketMappingSchema } from '../src/features/connectors/itop-ticket-mapping'
import type { DesktopConnectorDescriptor, ConnectorResource } from '../src/features/connectors'

const production = '11111111-1111-4111-8111-111111111111'
const staging = '22222222-2222-4222-8222-222222222222'

const noRequiredFields = { create: [], acknowledge: [], assign: [], internal_log: [], public_log: [], resolve: [], close: [] }
// Two iTop installations with different status fields, stimuli, and lifecycles.
const mappings = {
  [production]: itopTicketMappingSchema.parse({
    className: 'UserRequest', fields: { title: 'title', caller: 'caller_id', agent: 'agent_id', priority: 'priority' },
    // A default describes a new ticket, e.g. its priority.
    defaults: { priority: 3 },
    requiredFields: { ...noRequiredFields, create: ['title', 'caller'], assign: ['agent'] },
    stimuli: {
      acknowledge: { stimulus: 'ev_assign', from: ['new'] },
      assign: { stimulus: 'ev_assign', from: ['new', 'escalated_tto'] },
      resolve: { stimulus: 'ev_resolve', from: ['assigned'] },
      close: { stimulus: 'ev_close', from: ['resolved'] },
    },
  }),
  [staging]: itopTicketMappingSchema.parse({
    className: 'Incident', statusField: 'state', fields: { title: 'title' }, requiredFields: noRequiredFields,
    stimuli: { close: { stimulus: 'ev_finish', from: ['done'] }, resolve: { stimulus: 'ev_solve' } },
  }),
}
// Remote tickets per connection; staging keeps its lifecycle in `state`, not `status`.
const tickets = new Map<string, Map<number, JsonInputObject>>([
  [production, new Map<number, JsonInputObject>([
    [12, { status: 'resolved' }],
    [13, { status: 'new' }],
    [14, { status: 'assigned' }],
    [15, { status: 'new', request_type: 'incident', team_id: '3', agent_id: '2' }],
    [16, { status: 'new', request_type: '' }],
    [17, { status: 'new', request_type: '0' }],
    [18, { status: 'new', request_type: ['incident'] }],
  ])],
  [staging, new Map([[12, { state: 'done', status: 'new' }]])],
])

// People and organizations on the fake iTop. Its database compares text without regard to case, as iTop's MySQL does.
const directory = new Map<string, Array<Record<string, string | number>>>([
  ['Organization', [
    { id: 1, name: 'BitSentry' }, { id: 3, name: 'PT Digima Asia' }, { id: 4, name: 'Bank Mandiri' }, { id: 5, name: 'Mandiri Sekuritas' },
  ]],
  ['Person', [
    { id: 2, first_name: 'itop', name: 'poc' }, { id: 14, first_name: 'Ana', name: 'Lim', email: 'ana@example.com' }, { id: 90, first_name: 'Aji', name: 'Prayoga' },
    { id: 67, first_name: 'Christian Windi', name: 'Utomo' }, { id: 13075, first_name: 'Christian Windi', name: 'Utomo' },
  ]],
])
const condition = /^(\w+) (=|LIKE) '((?:[^'\\]|\\.)*)'$/
function directoryQuery(query: string) {
  const [, className, where] = /^SELECT (\w+) WHERE (.+)$/.exec(query) ?? []
  const rows = directory.get(className ?? '') ?? []
  const tests = (where ?? '').split(' AND ').map((part) => {
    const [, key, operator, raw] = condition.exec(part) ?? []
    const value = (raw ?? '').replace(/\\(.)/g, '$1').toLowerCase()
    return (row: Record<string, string | number>) => {
      const actual = String(row[key ?? ''] ?? '').toLowerCase()
      return operator === '=' ? actual === value : actual.includes(value.replace(/^%|%$/g, ''))
    }
  })
  return { className: className ?? '', rows: rows.filter((row) => tests.every((test) => test(row))) }
}

const itopFieldType = (key: string) => {
  if (key === 'fields') return 'json' as const
  return ['id', 'limit', 'page'].includes(key) ? 'number' as const : 'string' as const
}
const connector: DesktopConnectorDescriptor = {
  id: 'itop', name: 'iTop', version: '1.0.0', type: 'data_source', description: 'Tickets', auth: { fields: [] },
  actions: [
    ...['get_object', 'list_objects'].map((id) => ({ id, riskLevel: 'read' as const })),
    ...['create_object', 'update_object', 'apply_stimulus'].map((id) => ({ id, riskLevel: 'write' as const })),
  ].map(({ id, riskLevel }) => ({
    id, title: id, description: id, riskLevel,
    fields: ['class', 'fields', 'id', 'outputFields', 'comment', 'stimulus', 'query', 'limit', 'page'].map((key) => ({
      key, label: key, type: itopFieldType(key), required: false,
    })),
  })),
}

/** Fake iTop: serves each connection's own tickets and records every action it receives. */
function remote(resources?: ConnectorResource[]) {
  const received: Array<{ connectionId: string; actionId: string; id?: unknown }> = []
  const context: HostToolContext = {
    gateway: {} as HostToolContext['gateway'], session: { id: 'session' },
    connectorRuntime: { listConnectors: () => [connector] },
    connectorConnections: {
      list: async () => ([production, staging] as const).map((id) => ({
        id, name: id === production ? 'Production' : 'Staging', connectorId: 'itop' as const, enabled: true, authMode: 'token' as const,
        availability: 'configured' as const, target: 'https://itop.example', actions: connector.actions, ticketMapping: mappings[id],
      })),
      ...(resources === undefined ? {} : { listResources: async () => resources }),
      executeRead: async (request: ConnectorActionInput) => {
        received.push({ connectionId: request.connectionId, actionId: request.actionId, id: request.input.id })
        if (request.actionId === 'list_objects' && typeof request.input.query === 'string' && /^SELECT (Organization|Person) /.test(request.input.query)) {
          const found = directoryQuery(request.input.query)
          const objects = Object.fromEntries(found.rows.slice(0, Number(request.input.limit ?? 25)).map(({ id, ...fields }) => [
            `${found.className}::${String(id)}`, { code: 0, key: String(id), class: found.className, fields: { ...fields, friendlyname: Object.values(fields).join(' ') } },
          ]))
          return { connectorId: 'itop', actionId: request.actionId, ok: true, status: 200, summary: 'ok', data: { code: 0, objects } }
        }
        const id = Number(request.input.id)
        const ticket = tickets.get(request.connectionId)?.get(id)
        if (request.actionId !== 'get_object' || ticket === undefined) {
          return { connectorId: 'itop', actionId: request.actionId, ok: false, status: 404, summary: 'iTop object was not found' }
        }
        return { connectorId: 'itop', actionId: request.actionId, ok: true, status: 200, summary: 'ok', data: { code: 0, objects: { [`${String(request.input.class)}::${id}`]: { code: 0, fields: ticket } } } }
      },
    },
  }
  return { context, received }
}

async function run(context: HostToolContext, input: JsonInputObject) {
  const result = await ticketOperation(context, ticketOperationToolSchema.parse(input))
  return {
    error: result.error === undefined ? undefined : JSON.parse(result.error) as JsonObject,
    preview: result.output === undefined ? undefined : JSON.parse(result.output) as JsonObject,
  }
}

describe('ticket operations', () => {
  it('asks for the connection’s required fields instead of guessing them', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: production, operation: 'create', fields: { title: 'API outage' } })).resolves.toEqual({
      error: expect.objectContaining({ code: 'CLARIFICATION_REQUIRED', fields: ['caller'] }), preview: undefined,
    })
    await expect(run(context, { connectionId: production, operation: 'assign', ticketId: '13' })).resolves.toEqual({
      error: expect.objectContaining({ code: 'CLARIFICATION_REQUIRED', fields: ['agent'] }), preview: undefined,
    })
  })

  it('previews an Incident with lookups and link lists on a connection that maps UserRequest', async () => {
    const { context } = remote()
    const fields = {
      title: 'Payment API latency', org_id: { name: 'BitSentry' }, caller_id: { first_name: 'itop', name: 'poc' }, escalation_flag: 'yes',
      contacts_list: [{ contact_id: 14044, role_code: 'manual' }], parent_problem_id: 80085,
    }

    const { error, preview } = await run(context, { connectionId: production, operation: 'create', class: 'Incident', fields })

    expect(error).toBeUndefined()
    expect(preview).toMatchObject({ requiresApproval: true, input: { class: 'Incident', fields } })
  })

  it('finds the one organization a short name points to, so the create does not fail in iTop', async () => {
    const { context } = remote()
    const fields = { title: 'Upgrade add new compute node', org_id: { name: 'digima' }, caller_id: { first_name: 'aji', name: 'prayoga' } }

    const { error, preview } = await run(context, { connectionId: production, operation: 'create', fields })

    expect(error).toBeUndefined()
    expect(preview).toMatchObject({ input: { class: 'UserRequest', fields: { ...fields, org_id: { name: 'PT Digima Asia' } } } })
  })

  it('asks which record is meant, with names, when a lookup matches several or none, and proposes nothing', async () => {
    const { context } = remote()
    const create = (fields: JsonInputObject) => run(context, { connectionId: production, operation: 'create', fields: { title: 'x', caller: 2, ...fields } })

    await expect(create({ org_id: { name: 'mandiri' } })).resolves.toEqual({ preview: undefined, error: expect.objectContaining({
      code: 'CLARIFICATION_REQUIRED', fields: ['org_id'],
      candidates: [{ field: 'org_id', id: 4, name: 'Bank Mandiri' }, { field: 'org_id', id: 5, name: 'Mandiri Sekuritas' }],
    }) })
    await expect(create({ agent_id: { first_name: 'christian windi', name: 'utomo' } })).resolves.toMatchObject({ error: {
      fields: ['agent_id'], candidates: [{ id: 67, name: 'Christian Windi Utomo' }, { id: 13075, name: 'Christian Windi Utomo' }],
    } })
    await expect(create({ org_id: { name: 'nowhere' } })).resolves.toMatchObject({ preview: undefined, error: { code: 'CLARIFICATION_REQUIRED', fields: ['org_id'], candidates: [] } })
  })

  it('refuses a write on the parent Ticket class, named or taken from a linked card', async () => {
    const { context } = remote([stored(production, '13', { ref: 'T-000013', className: 'Ticket' })])

    await expect(run(context, { connectionId: production, operation: 'assign', class: 'Ticket', ticketId: '13', fields: { agent: 14 } })).resolves.toMatchObject({ error: { fields: ['class'] } })
    await expect(run(context, { connectionId: production, operation: 'internal_log', ticketId: 'T-000013', message: 'Note' })).resolves.toMatchObject({ error: { fields: ['class'] } })
  })

  it('writes a stock class under its iTop spelling', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: production, operation: 'create', class: 'incident', fields: { title: 'x' } })).resolves.toMatchObject({ preview: { input: { class: 'Incident' } } })
  })

  it('still refuses field names that are not iTop attribute names', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: production, operation: 'create', class: 'Incident', fields: { title: 'x', 'caller id': 3 } })).resolves.toMatchObject({
      error: { code: 'CLARIFICATION_REQUIRED', fields: ['caller id'] },
    })
  })

  it('refuses a status field and points to the lifecycle operations', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: production, operation: 'create', class: 'Incident', fields: { title: 'x', status: 'closed' } })).resolves.toMatchObject({
      error: { code: 'CLARIFICATION_REQUIRED', fields: ['status'] },
    })
  })

  it('reports a public log write as public whichever operation carries it', async () => {
    const { context } = remote()

    const { preview } = await run(context, { connectionId: production, operation: 'internal_log', ticketId: '12', message: 'Note', fields: { public_log: { add_item: { message: 'Visible', format: 'text' } } } })

    expect(preview).toMatchObject({ publicUpdate: true })
  })

  it('accepts the iTop attribute name for a required field the mapping names by alias', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: production, operation: 'create', fields: { title: 'API outage', caller_id: { email: 'ana@example.com' } } })).resolves.toMatchObject({
      error: undefined, preview: { input: { class: 'UserRequest', fields: { title: 'API outage', caller_id: { email: 'ana@example.com' } } } },
    })
  })

  it('appends public log entries in text format and explicitly identifies the audience', async () => {
    const { context } = remote()

    const { preview } = await run(context, { connectionId: production, operation: 'public_log', ticketId: '12', message: 'Investigating <now>' })

    expect(preview).toMatchObject({ publicUpdate: true, input: { fields: { public_log: { add_item: { message: 'Investigating <now>', format: 'text' } } } } })
  })

  it('refuses a customer-facing public log that still carries unfilled template placeholders', async () => {
    const { context } = remote()

    await expect(run(context, {
      connectionId: production, operation: 'public_log', ticketId: '12',
      message: 'Halo Bapak/Ibu, tiket Anda dengan nomor (Nomor Tiket) sedang kami proses.',
    })).resolves.toEqual({
      preview: undefined,
      error: expect.objectContaining({ code: 'UNFILLED_TEMPLATE_PLACEHOLDER', placeholders: ['(Nomor Tiket)'], fields: ['public_log'] }),
    })
    await expect(run(context, {
      connectionId: production, operation: 'public_log', ticketId: '12',
      message: 'Dear [Customer Name], ticket {{ticket_ref}} is under investigation.',
    })).resolves.toEqual({
      preview: undefined,
      error: expect.objectContaining({ code: 'UNFILLED_TEMPLATE_PLACEHOLDER', placeholders: ['{{ticket_ref}}', '[Customer Name]'] }),
    })
    await expect(run(context, {
      connectionId: production, operation: 'internal_log', ticketId: '12',
      message: 'Draft template still has (Nomor Tiket) before customer reply.',
    })).resolves.toMatchObject({ error: undefined, preview: { status: 'preview' } })
    await expect(run(context, {
      connectionId: production, operation: 'public_log', ticketId: '12',
      message: 'Halo Bapak/Ibu, tiket R-000123 (VPN outage) telah ditangani pada 14:00 (WIB).',
    })).resolves.toMatchObject({ error: undefined, preview: { publicUpdate: true } })
  })

  it('uses each connection’s own status field, stimulus, and allowed states', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: production, operation: 'close', ticketId: '12' })).resolves.toMatchObject({
      preview: { status: 'preview', input: { class: 'UserRequest', id: 12, stimulus: 'ev_close' }, observedTicketState: { field: 'status', value: 'resolved', allowedStates: ['resolved'] } },
    })
    await expect(run(context, { connectionId: staging, operation: 'close', ticketId: '12' })).resolves.toMatchObject({
      preview: { status: 'preview', input: { class: 'Incident', id: 12, stimulus: 'ev_finish' }, observedTicketState: { field: 'state', value: 'done', allowedStates: ['done'] } },
    })
  })

  it('refuses a transition from a state the connection does not allow, without a proposal', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: production, operation: 'close', ticketId: '13' })).resolves.toEqual({
      error: expect.objectContaining({ code: 'INVALID_TICKET_STATE', operation: 'close', currentState: 'new', allowedStates: ['resolved'] }), preview: undefined,
    })
  })

  it('creates no proposal when the ticket state cannot be read', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: production, operation: 'resolve', ticketId: '99' })).resolves.toEqual({
      error: expect.objectContaining({ code: 'TICKET_STATE_UNAVAILABLE' }), preview: undefined,
    })
  })

  it('previews a lifecycle with no source states configured and leaves the state check to iTop', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: staging, operation: 'resolve', ticketId: '12' })).resolves.toMatchObject({
      error: undefined, preview: { status: 'preview', requiresApproval: true },
    })
  })

  it('refuses to guess a lifecycle and requires a numeric mutation target', async () => {
    const { context } = remote()

    await expect(run(context, { connectionId: staging, operation: 'assign', ticketId: '12' })).resolves.toMatchObject({ error: { code: 'CLARIFICATION_REQUIRED', fields: ['assign'] } })
    await expect(run(context, { connectionId: production, operation: 'close', ticketId: 'R-000012' })).resolves.toMatchObject({ error: { code: 'CLARIFICATION_REQUIRED', fields: ['ticketId'] } })
    await expect(run(context, { connectionId: production, operation: 'close', ticketId: '12' })).resolves.toMatchObject({ preview: { requiresExplicitCloseRequest: true, requiresApproval: true } })
  })

  it('turns every ticket write into a proposal and never sends a write to iTop', async () => {
    const { context, received } = remote()
    const writes = [
      { operation: 'create', fields: { title: 'API outage', caller: 'Ana' } },
      { operation: 'acknowledge', ticketId: '13' },
      { operation: 'assign', ticketId: '13', fields: { agent: 'Budi' } },
      { operation: 'internal_log', ticketId: '14', message: 'Checked the load balancer' },
      { operation: 'public_log', ticketId: '14', message: 'We are investigating' },
      { operation: 'resolve', ticketId: '14' },
      { operation: 'close', ticketId: '12' },
    ]

    for (const write of writes) {
      await expect(run(context, { connectionId: production, ...write })).resolves.toMatchObject({ preview: { status: 'preview', requiresApproval: true } })
    }
    expect(received.filter(({ actionId }) => actionId !== 'get_object')).toEqual([])
  })

  it('gives only a new ticket the mapping defaults, so a log or lifecycle change cannot overwrite existing fields', async () => {
    const { context } = remote()

    const created = await run(context, { connectionId: production, operation: 'create', fields: { title: 'API outage', caller: 'Ana' } })
    expect(created.preview).toMatchObject({ input: { fields: { title: 'API outage', caller_id: 'Ana', priority: 3 } } })

    const existing = [
      { operation: 'internal_log', ticketId: '14', message: 'Checked the load balancer' },
      { operation: 'public_log', ticketId: '14', message: 'We are investigating' },
      { operation: 'assign', ticketId: '13', fields: { agent: 'Budi' } },
      { operation: 'resolve', ticketId: '14' },
      { operation: 'close', ticketId: '12' },
    ]
    for (const change of existing) {
      const { preview } = await run(context, { connectionId: production, ...change })
      const fields = (preview?.input as { fields: JsonObject }).fields
      expect(fields).not.toHaveProperty('priority')
    }
  })
})

const stored = (connectionId: string, externalId: string, state: ConnectorResource['state']): ConnectorResource => ({
  threadId: 'thread', connectionId, connectionName: 'Production', resourceType: 'ticket', externalId,
  url: `https://itop.example/pages/UI.php?operation=details&class=UserRequest&id=${externalId}`, title: 'Disk full', state, observedAt: '2026-09-30T09:00:00.000Z',
})
const assign = { operation: 'assign', ticketId: 'R-000013', fields: { agent: 14 } }

describe('required fields of an assignment', () => {
  // Requires what the pilot iTop requires: the request type under its own name, the team and the agent by alias.
  const needsRequestType = (context: HostToolContext) => {
    const { connectorConnections } = context
    if (connectorConnections === undefined) throw new Error('The fake iTop has no connections')
    const list = async () => (await connectorConnections.list()).map((connection) => ({
      ...connection,
      ticketMapping: itopTicketMappingSchema.parse({
        ...mappings[production], fields: { ...mappings[production].fields, team: 'team_id' },
        requiredFields: { ...noRequiredFields, assign: ['request_type', 'team', 'agent'], resolve: ['request_type'] },
      }),
    }))
    return { ...context, connectorConnections: { ...connectorConnections, list } }
  }
  const assign = { connectionId: production, operation: 'assign', ticketId: '15', fields: { team: 7, agent: 14 } }

  it('keeps the value the ticket already has, so the engineer is not asked for it', async () => {
    const { context } = remote()

    const { error, preview } = await run(needsRequestType(context), assign)

    expect(error).toBeUndefined()
    expect(preview).toMatchObject({ status: 'preview', input: { id: 15, stimulus: 'ev_assign', fields: { request_type: 'incident', team_id: 7, agent_id: 14 } } })
  })

  it('never replaces a value the engineer gave', async () => {
    const { context } = remote()

    const { preview } = await run(needsRequestType(context), { ...assign, fields: { ...assign.fields, request_type: 'service_request' } })

    expect(preview).toMatchObject({ input: { fields: { request_type: 'service_request' } } })
  })

  it('never takes the team or the agent from the ticket, because the assignment decides them', async () => {
    const { context } = remote()

    await expect(run(needsRequestType(context), { ...assign, fields: {} })).resolves.toEqual({
      error: expect.objectContaining({ code: 'CLARIFICATION_REQUIRED', fields: ['team', 'agent'] }), preview: undefined,
    })
  })

  it.each([['empty', '16'], ['an unset link', '17'], ['a list', '18'], ['absent', '13'], ['unreadable', '99']])('still asks when the value on the ticket is %s', async (_case, ticketId) => {
    const { context } = remote()

    await expect(run(needsRequestType(context), { ...assign, ticketId })).resolves.toEqual({
      error: expect.objectContaining({ code: 'CLARIFICATION_REQUIRED', fields: ['request_type'] }), preview: undefined,
    })
  })

  it('still asks for a required field of any other operation', async () => {
    const { context } = remote()

    await expect(run(needsRequestType(context), { connectionId: production, operation: 'resolve', ticketId: '15' })).resolves.toMatchObject({
      error: { code: 'CLARIFICATION_REQUIRED', fields: ['request_type'] },
    })
  })

  it('asks the agent to read a ticket named by reference before it asks the engineer for fields', async () => {
    const { context } = remote()

    await expect(run(needsRequestType(context), { ...assign, ticketId: 'R-000015' })).resolves.toMatchObject({
      error: { code: 'CLARIFICATION_REQUIRED', fields: ['ticketId'] },
    })
  })
})

describe('a ticket reference in a write', () => {
  it('writes to the class a linked reference was read with, and never to another class', async () => {
    const { context } = remote([stored(production, '83', { ref: 'I-000083', className: 'Incident' })])
    const note = { connectionId: production, operation: 'internal_log', ticketId: 'I-000083', message: 'Checked logs' }

    await expect(run(context, note)).resolves.toMatchObject({ error: undefined, preview: { input: { class: 'Incident', id: 83 } } })
    await expect(run(context, { ...note, class: 'UserRequest' })).resolves.toMatchObject({ error: { fields: ['ticketId'] } })
  })

  it('treats a linked card saved without a class as the mapped class', async () => {
    const { context } = remote([stored(production, '13', { ref: 'R-000013', status: 'new' })])

    await expect(run(context, { connectionId: production, operation: 'internal_log', class: 'Incident', ticketId: 'R-000013', message: 'Note' })).resolves.toMatchObject({ error: { fields: ['ticketId'] } })
  })

  it('resolves to the numeric id of the one ticket this conversation linked on that connection', async () => {
    const { context } = remote([stored(production, '13', { ref: 'R-000013', status: 'new' })])

    const { error, preview } = await run(context, { connectionId: production, ...assign })

    expect(error).toBeUndefined()
    expect(preview).toMatchObject({ status: 'preview', connectionId: production, input: { class: 'UserRequest', id: 13, stimulus: 'ev_assign' }, observedTicketState: { value: 'new' } })
  })

  it('asks for clarification when no linked ticket has that reference', async () => {
    const { context } = remote([stored(production, '14', { ref: 'R-000014', status: 'assigned' })])

    await expect(run(context, { connectionId: production, ...assign })).resolves.toEqual({
      error: expect.objectContaining({ code: 'CLARIFICATION_REQUIRED', fields: ['ticketId'] }), preview: undefined,
    })
  })

  it('asks which ticket when more than one linked ticket has that reference', async () => {
    const { context, received } = remote([stored(production, '13', { ref: 'R-000013' }), stored(production, '14', { ref: 'R-000013' })])

    const { error, preview } = await run(context, { connectionId: production, ...assign })

    expect(preview).toBeUndefined()
    expect(error).toMatchObject({ code: 'CLARIFICATION_REQUIRED', fields: ['ticketId'], message: expect.stringContaining('More than one linked ticket') })
    expect(received).toEqual([])
  })

  it('never uses a ticket linked through another connection', async () => {
    const { context } = remote([stored(staging, '13', { ref: 'R-000013', state: 'new' })])

    await expect(run(context, { connectionId: production, ...assign })).resolves.toMatchObject({ error: { code: 'CLARIFICATION_REQUIRED', fields: ['ticketId'] } })
  })

  it('ignores a linked document and a resource whose state has no such reference', async () => {
    const document = { ...stored(production, '13', { ref: 'R-000013' }), resourceType: 'document' as const }
    const { context } = remote([document, stored(production, '15', { status: 'new' })])

    await expect(run(context, { connectionId: production, ...assign })).resolves.toMatchObject({ error: { code: 'CLARIFICATION_REQUIRED' } })
  })

  it('uses the connection’s own reference field, not a fixed one', async () => {
    const { context } = remote([stored(staging, '12', { reference: 'INC-12', state: 'done' })])
    mappings[staging] = itopTicketMappingSchema.parse({ ...mappings[staging], referenceField: 'reference', stimuli: { close: { stimulus: 'ev_finish', from: ['done'] } } })

    const { preview } = await run(context, { connectionId: staging, operation: 'close', ticketId: 'INC-12' })

    expect(preview).toMatchObject({ input: { class: 'Incident', id: 12, stimulus: 'ev_finish' } })
  })

  it('leaves a numeric id and every other operation untouched', async () => {
    const { context } = remote([stored(production, '99', { ref: '13' })])

    await expect(run(context, { connectionId: production, operation: 'assign', ticketId: '13', fields: { agent: 14 } })).resolves.toMatchObject({ preview: { input: { id: 13 } } })
  })
})

describe('ticket create from a customer report', () => {
  const report = {
    id: '33333333-3333-4333-8333-333333333333', threadId: 'thread', clientRequestId: '44444444-4444-4444-8444-444444444444',
    channel: 'email' as const, sender: 'ops@customer.example', receivedAt: '2026-10-15T09:12:00+07:00', timeZone: 'Asia/Jakarta',
    reportText: 'Original customer text', submittedBy: 'wira', operationId: null, createdAt: '2026-10-15T02:13:00.000Z',
  }

  it('puts the report in the private log only and passes it to the proposal', async () => {
    const { context } = remote()
    const proposals: Array<{ request: ConnectorActionInput; meta: unknown }> = []
    context.connectorConnections = {
      ...context.connectorConnections!,
      getCustomerReport: async (id: string) => id === report.id ? report : null,
      proposeWrite: async (request: ConnectorActionInput, meta?: unknown) => { proposals.push({ request, meta }); return { id: 'proposal' } as never },
    }
    await run(context, { connectionId: production, operation: 'create', fields: { title: 'Mail outage', caller: 'Ana' }, customerReportId: report.id })

    expect(proposals).toHaveLength(1)
    const fields = proposals[0].request.input.fields as JsonObject
    expect(fields.private_log).toEqual({ add_item: { message: expect.stringContaining('Original customer text'), format: 'text' } })
    expect(fields).not.toHaveProperty('public_log')
    expect(JSON.stringify({ title: fields.title, description: fields.description })).not.toContain('Original customer text')
    expect(proposals[0].meta).toEqual({ ticketOperation: 'create', customerReportId: report.id })
  })

  it('refuses an unknown report and a report on a non-create operation without proposing', async () => {
    const { context } = remote()
    context.connectorConnections = { ...context.connectorConnections!, getCustomerReport: async () => null }
    await expect(run(context, { connectionId: production, operation: 'create', fields: { title: 'x', caller: 'Ana' }, customerReportId: report.id })).resolves.toMatchObject({ error: { code: 'CUSTOMER_REPORT_NOT_FOUND' } })
    await expect(run(context, { connectionId: production, operation: 'internal_log', ticketId: '14', message: 'x', customerReportId: report.id })).resolves.toMatchObject({ error: { code: 'CLARIFICATION_REQUIRED' } })
  })

  it('sets the ticket origin from the report channel only when the connection maps an origin field', async () => {
    const { context } = remote()
    const proposals: Array<{ request: ConnectorActionInput }> = []
    const connections = await context.connectorConnections!.list()
    context.connectorConnections = {
      ...context.connectorConnections!,
      list: async () => connections.map((row) => row.id === production ? { ...row, ticketMapping: { ...row.ticketMapping!, originField: 'origin' } } : row),
      getCustomerReport: async () => report,
      proposeWrite: async (request: ConnectorActionInput) => { proposals.push({ request }); return { id: 'proposal' } as never },
    }
    await run(context, { connectionId: production, operation: 'create', fields: { title: 'Mail outage', caller: 'Ana' }, customerReportId: report.id })
    await run(context, { connectionId: staging, operation: 'create', fields: { title: 'Mail outage' }, customerReportId: report.id })
    expect((proposals[0].request.input.fields as JsonObject).origin).toBe('mail')
    expect(proposals[1].request.input.fields).not.toHaveProperty('origin')
  })
})
