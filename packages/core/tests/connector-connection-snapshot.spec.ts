import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  CONNECTOR_CONNECTIONS_STORE_KEY,
  CONNECTOR_OPERATIONS_STORE_KEY,
  type DesktopConnectorStoredAuthRecord,
  type DesktopConnectorStoredAuthStore,
} from '../src/features/connectors'
import { createDesktopConnectorHandlers } from '../src/features/connectors/create-desktop-connector-handlers'
import { createDesktopNodeConnectorRuntimeService } from '../src/features/connectors/node'

const connectionId = '11111111-1111-4111-8111-111111111111'
const originalItopAllowlist = process.env.ITOP_ALLOWED_BASE_URLS

function memoryAuthStore(): DesktopConnectorStoredAuthStore & { records: Map<string, DesktopConnectorStoredAuthRecord> } {
  const records = new Map<string, DesktopConnectorStoredAuthRecord>()
  return {
    records,
    get: async (id) => records.get(id) ?? {},
    set: async (id, value) => { records.set(id, value); return value },
    clear: async (id) => { records.delete(id) },
  }
}

// A minimal iTop connector with one read action, installed through the public artifact path.
const itopArtifact = Buffer.from(`
exports.connector = {
  id: 'itop', name: 'iTop', version: '1.0.0', description: 'Tickets fixture.', auth: { fields: [] },
  actions: [{ id: 'get_object', title: 'Read', description: 'Read', riskLevel: 'read', fields: [],
    execute() { return { ok: true, status: 200, summary: 'read', data: { ok: true } } } }],
}
`, 'utf-8').toString('base64')

describe('stored connector connections', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'bitsentry-connections-')); process.env.ITOP_ALLOWED_BASE_URLS = 'https://itop.example' })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    if (originalItopAllowlist === undefined) delete process.env.ITOP_ALLOWED_BASE_URLS
    else process.env.ITOP_ALLOWED_BASE_URLS = originalItopAllowlist
  })

  async function setup() {
    const authStore = memoryAuthStore()
    const service = createDesktopNodeConnectorRuntimeService([path.join(root, 'connectors')], authStore)
    await service.installFromArtifact({ artifactBase64: itopArtifact })
    const save = (baseUrl: string, authToken: string) => service.saveConnectorConnection({
      id: connectionId, name: 'Itop Bitsentry', connectorId: 'itop', enabled: true, auth: { baseUrl, authToken },
    })
    const current = async () => {
      const [connection] = await service.listConnectorConnections()
      if (connection === undefined) throw new Error('No connection stored')
      return connection
    }
    const read = (expected: { target: string; revision?: string }) => service.executeConnectorAction(
      { connectionId, actionId: 'get_object', input: {} }, undefined, { requiredRiskLevel: 'read', expectedConnection: expected },
    )
    return { authStore, service, save, current, read }
  }

  it('gives a connection a new revision on every save, including a credential-only edit', async () => {
    const { save, current } = await setup()

    await save('https://itop.example', 'first-token')
    const first = (await current()).revision
    await save('https://itop.example', 'second-token')
    const second = (await current()).revision

    expect(first).toEqual(expect.any(String))
    expect(second).toEqual(expect.any(String))
    expect(second).not.toBe(first)
  })

  it('runs a read on the connection snapshot the tool saw', async () => {
    const { save, current, read } = await setup()
    await save('https://itop.example', 'first-token')
    const { target, revision } = await current()

    await expect(read({ target, revision })).resolves.toMatchObject({ ok: true })
  })

  it('refuses a read when the connection credentials changed after the tool listed it', async () => {
    const { save, current, read } = await setup()
    await save('https://itop.example', 'first-token')
    const { target, revision } = await current()
    await save('https://itop.example', 'second-token')

    await expect(read({ target, revision })).rejects.toThrow('Connection changed. Retry the read.')
  })

  it('refuses to change an existing connection to another endpoint', async () => {
    const { save } = await setup()
    await save('https://itop.example', 'first-token')
    await expect(save('https://other.example', 'first-token')).rejects.toThrow('new named connection')
  })
})

describe('connector credential handlers', () => {
  it('returns public settings and preserves saved credentials through public settings edits', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'bitsentry-public-auth-'))
    try {
      const authStore = memoryAuthStore()
      const service = createDesktopNodeConnectorRuntimeService(
        [path.join(root, 'connectors')],
        authStore,
      )
      await service.installFromArtifact({
        artifactBase64: Buffer.from(
          `
exports.connector = {
  id: 'auth-fixture', name: 'Auth fixture', version: '1.0.0', description: 'Stored auth fixture.',
  auth: { fields: [
    { key: 'endpoint', label: 'Endpoint', type: 'string', required: true },
    { key: 'token', label: 'Token', type: 'string', required: true, secret: true },
  ] },
  actions: [{ id: 'verify', title: 'Verify', description: 'Verify configured auth.', riskLevel: 'read', fields: [],
    execute(context) { return { ok: context.auth.token === 'fixture-secret', status: 200, summary: 'Auth checked.', data: { endpoint: context.auth.endpoint } } } }],
}
`,
          'utf-8',
        ).toString('base64'),
      })
      const handlers = createDesktopConnectorHandlers(service, authStore)
      const update = handlers['connectors:updateStoredAuth']
      const read = handlers['connectors:getStoredAuth']
      if (update === undefined || read === undefined)
        throw new Error('Stored auth handlers unavailable')

      await expect(
        update({
          connectorId: 'auth-fixture',
          auth: {
            endpoint: 'https://first.example',
            token: 'fixture-secret',
            undeclared: 'private-value',
          },
        }),
      ).resolves.toEqual({ endpoint: 'https://first.example' })
      await authStore.set('auth-fixture', {
        endpoint: 'https://first.example',
        token: 'fixture-secret',
        undeclared: 'legacy-private-value',
      })
      await expect(read({ connectorId: 'auth-fixture' })).resolves.toEqual({
        endpoint: 'https://first.example',
      })

      for (const auth of [
        { endpoint: 'https://edited.example' },
        { endpoint: 'https://edited.example', token: '' },
      ]) {
        await expect(
          update({ connectorId: 'auth-fixture', auth }),
        ).resolves.toEqual({ endpoint: 'https://edited.example' })
        await expect(
          service.executeAction({
            connectorId: 'auth-fixture',
            actionId: 'verify',
            auth: {},
            input: {},
          }),
        ).resolves.toMatchObject({
          ok: true,
          data: { endpoint: 'https://edited.example' },
        })
      }
      await expect(read({ connectorId: 'auth-fixture' })).resolves.toEqual({
        endpoint: 'https://edited.example',
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['connectors:getStoredAuth', {}],
    ['connectors:updateStoredAuth', { auth: { anything: 'value' } }],
    ['connectors:clearStoredAuth', {}],
  ])('%s cannot reach the internal connection and proposal records', async (channel, extra) => {
    const authStore = memoryAuthStore()
    const service = createDesktopNodeConnectorRuntimeService([], authStore)
    const handlers = createDesktopConnectorHandlers(service, authStore)
    authStore.records.set(CONNECTOR_CONNECTIONS_STORE_KEY, { connections: '[]' })
    authStore.records.set(CONNECTOR_OPERATIONS_STORE_KEY, { operations: '[{"kept":true}]' })

    for (const connectorId of [CONNECTOR_OPERATIONS_STORE_KEY, CONNECTOR_CONNECTIONS_STORE_KEY, ` ${CONNECTOR_OPERATIONS_STORE_KEY} `]) {
      // Some handlers throw before returning a promise; both count as a refusal.
      await expect((async () => handlers[channel]?.({ connectorId, ...extra }))()).rejects.toThrow('reserved')
    }

    expect(authStore.records.get(CONNECTOR_OPERATIONS_STORE_KEY)).toEqual({ operations: '[{"kept":true}]' })
    expect(authStore.records.get(CONNECTOR_CONNECTIONS_STORE_KEY)).toEqual({ connections: '[]' })
  })

  it('still clears the credentials of an ordinary connector', async () => {
    const authStore = memoryAuthStore()
    const handlers = createDesktopConnectorHandlers(createDesktopNodeConnectorRuntimeService([], authStore), authStore)
    authStore.records.set('sentry', { token: 'value' })

    await expect(handlers['connectors:clearStoredAuth']?.({ connectorId: 'sentry' })).resolves.toEqual({ success: true })

    expect(authStore.records.has('sentry')).toBe(false)
  })
})
