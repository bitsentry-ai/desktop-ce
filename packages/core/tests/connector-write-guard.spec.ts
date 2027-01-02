import type { JsonObject } from "../src/shared/json";
import { describe, expect, it } from 'vitest'
import { executeHostTool, type HostToolContext } from '../src/features/agent-runtime/host-tools'
import { itopTicketMappingSchema } from '../src/features/connectors/itop-ticket-mapping'
import type { DesktopConnectorDescriptor } from '../src/features/connectors'

const mappedConnection = '11111111-1111-4111-8111-111111111111'
const unmappedConnection = '22222222-2222-4222-8222-222222222222'

const field = (key: string, type: 'string' | 'number' | 'json', required = false, defaultValue?: string) => ({
  key, label: key, type, required, ...(defaultValue === undefined ? {} : { defaultValue }),
})
const classField = field('class', 'string', false, 'UserRequest')
const common = [field('outputFields', 'string', false, '*'), field('comment', 'string')]
// Mirrors the write actions of the real iTop connector, including the default class.
const connector: DesktopConnectorDescriptor = {
  id: 'itop', name: 'iTop', version: '1.0.0', type: 'data_source', description: 'Tickets', auth: { fields: [] },
  actions: [
    { id: 'create_object', fields: [classField, field('fields', 'json', true), ...common] },
    { id: 'update_object', fields: [classField, field('id', 'number', true), field('fields', 'json', true), ...common] },
    { id: 'apply_stimulus', fields: [classField, field('id', 'number', true), field('stimulus', 'string', true), field('fields', 'json'), ...common] },
  ].map((action) => ({ ...action, title: action.id, description: action.id, riskLevel: 'write' as const })),
}
const mapping = itopTicketMappingSchema.parse({
  className: 'UserRequest', fields: { title: 'title' },
  requiredFields: { create: [], acknowledge: [], assign: [], internal_log: [], public_log: [], resolve: [], close: [] },
  stimuli: {},
})

function context(): HostToolContext {
  const connection = (id: string, name: string, ticketMapping?: typeof mapping) => ({
    id, name, connectorId: 'itop' as const, enabled: true, authMode: 'token' as const, availability: 'configured' as const,
    target: 'https://itop.example', actions: connector.actions, ...(ticketMapping === undefined ? {} : { ticketMapping }),
  })
  return {
    gateway: {} as HostToolContext['gateway'], session: { id: 'session' },
    connectorRuntime: { listConnectors: () => [connector] },
    connectorConnections: {
      list: async () => [connection(mappedConnection, 'Mapped', mapping), connection(unmappedConnection, 'Unmapped')],
    },
  }
}

async function proposeWrite(connectionId: string, actionId: string, input: JsonObject) {
  const result = await executeHostTool(context(), 'propose_connector_write', { connectionId, actionId, input })
  return {
    error: result?.error === undefined ? undefined : JSON.parse(result.error) as { code: string },
    preview: result?.output === undefined ? undefined : JSON.parse(result.output) as JsonObject,
  }
}

const ticketWrites: Array<[string, JsonObject]> = [
  ['create_object', { class: 'UserRequest', fields: { title: 'API outage' } }],
  ['update_object', { class: 'UserRequest', id: 12, fields: { title: 'Renamed' } }],
  ['apply_stimulus', { class: 'UserRequest', id: 12, stimulus: 'ev_close' }],
]

describe('generic iTop write proposals', () => {
  it.each(ticketWrites)('previews a generic %s on a connection without a ticket mapping', async (actionId, input) => {
    await expect(proposeWrite(unmappedConnection, actionId, input)).resolves.toMatchObject({
      error: undefined, preview: { status: 'preview', requiresApproval: true },
    })
  })

  it.each(ticketWrites.filter(([actionId]) => actionId !== 'update_object'))('refuses a generic %s on the mapped ticket class', async (actionId, input) => {
    await expect(proposeWrite(mappedConnection, actionId, input)).resolves.toEqual({
      error: expect.objectContaining({ code: 'USE_TICKET_OPERATION' }), preview: undefined,
    })
  })

  it('previews a plain field update on the mapped ticket class', async () => {
    await expect(proposeWrite(mappedConnection, 'update_object', { class: 'UserRequest', id: 12, fields: { escalation_flag: 'yes', contacts_list: [{ contact_id: 14044, role_code: 'manual' }] } })).resolves.toMatchObject({
      error: undefined, preview: { status: 'preview', requiresApproval: true },
    })
  })

  it('refuses a generic write that leaves the class out or changes its case', async () => {
    // The connector defaults the class to UserRequest, so omitting it still targets the mapped class.
    await expect(proposeWrite(mappedConnection, 'create_object', { fields: { title: 'API outage' } })).resolves.toMatchObject({
      error: { code: 'USE_TICKET_OPERATION' }, preview: undefined,
    })
    await expect(proposeWrite(mappedConnection, 'create_object', { class: 'userrequest', fields: { title: 'API outage' } })).resolves.toMatchObject({
      error: { code: 'USE_TICKET_OPERATION' }, preview: undefined,
    })
  })

  it('asks for the ticket class instead of the parent Ticket class', async () => {
    await expect(proposeWrite(unmappedConnection, 'update_object', { class: 'Ticket', id: 12, fields: { title: 'Renamed' } })).resolves.toMatchObject({
      error: { code: 'CLARIFICATION_REQUIRED' }, preview: undefined,
    })
  })

  it('still previews a generic write on an iTop class that is not the mapped ticket class', async () => {
    await expect(proposeWrite(mappedConnection, 'create_object', { class: 'Organization', fields: { name: 'Acme' } })).resolves.toMatchObject({
      error: undefined, preview: { status: 'preview', requiresApproval: true, input: { class: 'Organization' } },
    })
  })

  it('refuses a generic public log update that still carries a template placeholder', async () => {
    const reply = (message: string) => ({ class: 'UserRequest', id: 12, fields: { public_log: { add_item: { message, format: 'text' } } } })

    await expect(proposeWrite(unmappedConnection, 'update_object', reply('Tiket Anda (Nomor Tiket) sedang kami proses.'))).resolves.toEqual({
      error: expect.objectContaining({ code: 'UNFILLED_TEMPLATE_PLACEHOLDER', placeholders: ['(Nomor Tiket)'] }), preview: undefined,
    })
    await expect(proposeWrite(unmappedConnection, 'update_object', reply('Tiket Anda R-000012 sedang kami proses.'))).resolves.toMatchObject({
      error: undefined, preview: { status: 'preview', requiresApproval: true },
    })
  })

  it('still lets ticket_operation propose a write on the mapped class', async () => {
    const result = await executeHostTool(context(), 'ticket_operation', {
      connectionId: mappedConnection, operation: 'create', fields: { title: 'API outage' },
    })

    expect(result?.error).toBeUndefined()
    expect(JSON.parse(result?.output ?? '{}')).toMatchObject({
      status: 'preview', requiresApproval: true, ticketOperation: 'create', input: { class: 'UserRequest' },
    })
  })
})
