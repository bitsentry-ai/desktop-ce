import type { JsonInputObject, JsonObject } from "../src/shared/json";
import { describe, expect, it } from 'vitest'
import {
  describeConnectorConnection,
  desktopCodeConnectorSchema,
  desktopConnectorDescriptorSchema,
  DesktopConnectorRegistry,
  DesktopConnectorRuntimeService,
  ConnectorOperationService,
  refreshLinkedConnectorResource,
  StoredConnectorResources,
  validateConnectorConnection,
  type DesktopConnectorStoredAuthRecord,
  type DesktopConnectorStoredAuthStore,
  type ConnectorConnectionInput,
  type ConnectorResource,
  type ConnectorWriteRuntime,
} from '../src/features/connectors'
import { ConnectorConnectionStore } from '../src/features/connectors/connector-connection-store'
import { StoredConnectorOperations } from '../src/features/connectors/connector-operation-store'

const connector = desktopConnectorDescriptorSchema.parse({
  id: 'third-party.time', name: 'Custom time tracker', version: '1', description: 'Example configurable adapter',
  auth: {
    fields: [
      { key: 'apiKey', label: 'Key', type: 'string', required: false, secret: true },
      { key: 'user', label: 'User', type: 'string', required: false },
      { key: 'password', label: 'Password', type: 'string', required: false, secret: true },
    ],
    requiredSets: [['apiKey'], ['user', 'password']],
  },
  actions: [
    { id: 'read_entry', title: 'Read entry', description: 'Read entry', riskLevel: 'read', fields: [{ key: 'id', label: 'ID', type: 'number', required: true }] },
    { id: 'log_time', title: 'Log time', description: 'Log time', riskLevel: 'write', fields: [{ key: 'seconds', label: 'Seconds', type: 'number', required: true }] },
  ],
  metadata: { persistence: { configVersion: 2, destinationField: 'serviceUrl', configFields: [
    { key: 'serviceUrl', label: 'Service', type: 'string', required: true },
    { key: 'project', label: 'Project', type: 'string', required: false },
    { key: 'mapping', label: 'Mapping', type: 'json', required: false },
  ], resources: [{ type: 'time_entry', stateVersion: 1, readActionId: 'read_entry' }], eventChannels: [] } },
})
const connectionId = '50000000-0000-4000-8000-000000000001'
const input: ConnectorConnectionInput = {
  id: connectionId, name: 'Custom timer', connectorId: connector.id, enabled: true,
  configVersion: 2, config: { serviceUrl: 'https://timer.example.test/api', project: 'ops' }, auth: { apiKey: 'private-value' },
}

function credentials(): DesktopConnectorStoredAuthStore {
  const values = new Map<string, DesktopConnectorStoredAuthRecord>()
  return {
    get: async (id) => values.get(id) ?? {},
    set: async (id, value) => { values.set(id, structuredClone(value)); return value },
    clear: async (id) => { values.delete(id) },
  }
}

describe('generic named connection contract', () => {
  it('admits a new connector from its descriptor and exposes no credentials', () => {
    const connection = validateConnectorConnection(input, connector)
    const publicConnection = describeConnectorConnection(connection, connector)
    expect(publicConnection.connectorId).toBe('third-party.time')
    expect(publicConnection.target).toBe('https://timer.example.test/api')
    expect(publicConnection.configVersion).toBe(2)
    expect(JSON.stringify(publicConnection)).not.toContain('private-value')
    expect(publicConnection).not.toHaveProperty('auth')
  })

  it('rejects a missing connector, incompatible configuration, credentials in JSON and an unusable destination', () => {
    expect(() => validateConnectorConnection(input)).toThrow()
    expect(() => validateConnectorConnection({ ...input, configVersion: 1 }, connector)).toThrow()
    expect(() => validateConnectorConnection({ ...input, config: { ...input.config, mapping: { apiKey: 'private-value' } } }, connector)).toThrow()
    expect(() => validateConnectorConnection({ ...input, config: { serviceUrl: 'https://user:pass@timer.example.test/api' } }, connector)).toThrow()
  })

  it('accepts either complete credential set and refuses a half set', () => {
    expect(() => validateConnectorConnection({ ...input, auth: { user: 'engineer', password: 'private-value' } }, connector)).not.toThrow()
    expect(() => validateConnectorConnection({ ...input, auth: { user: 'engineer' } }, connector)).toThrow('credentials are incomplete')
  })

  it('keeps an iTop ticket mapping that is sent beside the configuration', () => {
    const itop = desktopConnectorDescriptorSchema.parse({
      id: 'itop', name: 'iTop', version: '1', description: 'Tickets',
      auth: { fields: [{ key: 'authToken', label: 'Token', type: 'string', required: false, secret: true }] },
      actions: [{ id: 'get_object', title: 'Get', description: 'Get', riskLevel: 'read', fields: [] }],
      metadata: { persistence: { configVersion: 1, destinationField: 'endpoint', configFields: [
        { key: 'endpoint', label: 'Instance URL', type: 'string', required: true },
        { key: 'ticketMapping', label: 'Mapping', type: 'json', required: false },
      ], resources: [{ type: 'ticket', stateVersion: 1, readActionId: 'get_object' }], eventChannels: [] } },
    })
    const mapping = {
      className: 'Incident', fields: { title: 'title' },
      requiredFields: { create: [], acknowledge: [], assign: [], internal_log: [], public_log: [], resolve: [], close: [] },
      stimuli: {},
    }
    const base = { id: connectionId, name: 'Service desk', connectorId: 'itop', enabled: true, configVersion: 1, auth: { authToken: 'private-value' } }

    const beside = validateConnectorConnection({ ...base, config: { endpoint: 'https://itop.example.test' }, ticketMapping: mapping }, itop)
    const inside = validateConnectorConnection({ ...base, config: { endpoint: 'https://itop.example.test', ticketMapping: mapping } }, itop)
    const none = validateConnectorConnection({ ...base, config: { endpoint: 'https://itop.example.test' } }, itop)

    expect(beside.ticketMapping).toMatchObject({ className: 'Incident' })
    expect(beside.config).toMatchObject({ ticketMapping: { className: 'Incident' } })
    expect(inside.ticketMapping).toMatchObject({ className: 'Incident' })
    expect(none.ticketMapping).toBeUndefined()
    expect(none.config).not.toHaveProperty('ticketMapping')
  })

  it('reports the endpoint the requests really use, never a separate stored copy', () => {
    const stored = { ...input, target: 'https://approved.example.test/api' }
    expect(() => validateConnectorConnection(stored, connector)).toThrow()
    expect(describeConnectorConnection({ ...input }, connector).target).toBe('https://timer.example.test/api')
  })
})

describe('editing a stored connection', () => {
  async function stored() {
    const store = new ConnectorConnectionStore(credentials())
    await store.save(input, connector)
    return store
  }

  it('keeps the stored credentials when only the name or a provider setting changes', async () => {
    const store = await stored()
    await store.save({ ...input, name: 'Renamed timer', config: { ...input.config, project: 'platform' }, auth: {} }, connector)

    const [row] = await store.list()
    expect(row).toMatchObject({ name: 'Renamed timer', config: { project: 'platform' }, auth: { apiKey: 'private-value' } })
  })

  it('does not send stored credentials to a destination the engineer did not enter them for', async () => {
    const store = await stored()
    await expect(store.save({ ...input, config: { serviceUrl: 'https://elsewhere.example.test/api' }, auth: {} }, connector)).rejects.toThrow('credentials are incomplete')

    const [row] = await store.list()
    expect(row?.config).toMatchObject({ serviceUrl: 'https://timer.example.test/api' })
  })

  it('replaces the whole credential set when new credentials are given', async () => {
    const store = await stored()
    await store.save({ ...input, auth: { user: 'engineer', password: 'new-password' } }, connector)

    const [row] = await store.list()
    expect(row?.auth).toEqual({ user: 'engineer', password: 'new-password' })
  })

  it('keeps a disabled connection disabled and a stored connection on the connector it was created for', async () => {
    const store = await stored()
    await store.save({ ...input, enabled: false, auth: {} }, connector)
    expect((await store.list())[0]?.enabled).toBe(false)

    await expect(store.save({ ...input, connectorId: 'other.connector', auth: {} }, connector)).rejects.toThrow()
  })

  it('makes an approval for an earlier setting stale even when the destination stays the same', async () => {
    const store = await stored()
    const executed: unknown[] = []
    const operations = new StoredConnectorOperations(credentials())
    const resolve = async (id: string): Promise<ConnectorWriteRuntime> => {
      const row = (await store.list()).find((item) => item.id === id)!
      const execute = async (request: unknown) => { executed.push(request); return { ok: true, status: 200, data: {} } }
      return { connection: describeConnectorConnection(row, connector), connector, execute, read: execute } satisfies ConnectorWriteRuntime
    }
    const service = new ConnectorOperationService(operations, resolve)
    const proposal = await service.propose('thread', { connectionId, actionId: 'log_time', input: { seconds: 60 } })

    await store.save({ ...input, config: { ...input.config, project: 'a-different-project' }, auth: {} }, connector)

    await expect(service.approve('thread', proposal.id, false)).rejects.toThrow('Connection changed')
    expect(executed).toEqual([])
  })
})

describe('reading generic resources through the connector declared action', () => {
  const resource: ConnectorResource = {
    threadId: 'thread', connectionId, connectionName: 'Custom timer', resourceType: 'time_entry', externalId: '42',
    url: 'https://timer.example.test/42', title: 'Investigation', state: { seconds: 15 }, stateVersion: 1,
    observedAt: '2026-10-01T00:00:00.000Z', selected: true,
  }

  it('refreshes a resource with the id in the form its read action declares', async () => {
    let value: DesktopConnectorStoredAuthRecord = { resources: JSON.stringify([resource]) }
    const store = new StoredConnectorResources({ get: async () => value, set: async (_id, next) => { value = next; return next }, clear: async () => {} })
    const reads: Array<JsonInputObject> = []
    const read = async (request: { actionId: string; input: JsonInputObject }) => {
      reads.push(request.input)
      return { ok: true, status: 200, data: { resources: [{ resourceType: 'time_entry', stateVersion: 1, externalId: '42', title: 'Investigation', url: 'https://timer.example.test/42', state: { seconds: 30 } }] } }
    }
    const runtime = { connection: describeConnectorConnection(validateConnectorConnection(input, connector), connector), connector, execute: read, read } satisfies ConnectorWriteRuntime

    const refreshed = await refreshLinkedConnectorResource({ threadId: 'thread', connectionId, resourceType: 'time_entry', externalId: '42' }, store, runtime)

    expect(refreshed).toMatchObject({ externalId: '42', state: { seconds: 30 }, selected: true })
    expect(reads).toEqual([{ id: 42 }])
  })
})

describe('connector execution', () => {
  it('validates configuration before connector execution and validates generic resource state before returning it', async () => {
    const receivedConfigs: Array<JsonObject | undefined> = []
    let state: JsonObject = { seconds: 15 }
    const code = desktopCodeConnectorSchema.parse({ ...connector,
      persistence: { validateConfig: (value: JsonObject) => value, validateResourceState: ({ state: value }: { state: unknown }) => value },
      actions: [{ ...connector.actions[0], execute: ({ config }: { config?: JsonObject }) => {
        receivedConfigs.push(config)
        return { ok: true, status: 200, summary: 'Entry', data: { resources: [{ resourceType: 'time_entry', stateVersion: 1, externalId: '42', title: 'Investigation', url: 'https://timer.example.test/42', state }] } }
      } }],
    })
    const runtime = new DesktopConnectorRuntimeService(new DesktopConnectorRegistry([{ connector: code, entryPath: '/example/connector.js', connectorRoot: '/example', referenceRepositoryPath: '/example' }]))
    const request = { connectorId: connector.id, actionId: 'read_entry', input: { id: 42 }, auth: input.auth, connectionConfig: { version: 2, value: input.config as JsonObject } }
    await expect(runtime.executeAction({ ...request, connectionConfig: { ...request.connectionConfig, version: 1 } })).rejects.toThrow('upgrade_required')
    expect(receivedConfigs).toEqual([])
    await expect(runtime.executeAction(request)).resolves.toMatchObject({ ok: true })
    expect(receivedConfigs).toEqual([input.config])
    state = { apiKey: 'private-value' }
    await expect(runtime.executeAction(request)).rejects.toThrow('invalid_configuration')
  })

  it('refuses to run with an incomplete credential set', async () => {
    const code = desktopCodeConnectorSchema.parse({ ...connector,
      persistence: { validateConfig: (value: JsonObject) => value, validateResourceState: ({ state: value }: { state: unknown }) => value },
      actions: [{ ...connector.actions[0], execute: () => ({ ok: true, status: 200, summary: 'Entry', data: {} }) }],
    })
    const runtime = new DesktopConnectorRuntimeService(new DesktopConnectorRegistry([{ connector: code, entryPath: '/example/connector.js', connectorRoot: '/example', referenceRepositoryPath: '/example' }]))
    await expect(runtime.executeAction({ connectorId: connector.id, actionId: 'read_entry', input: { id: 42 }, auth: { user: 'engineer' }, connectionConfig: { version: 2, value: input.config as JsonObject } })).rejects.toThrow('credentials are incomplete')
  })
})
