import { describe, expect, it } from 'vitest'
import { ConnectorConnectionStore } from '../src/features/connectors/connector-connection-store'
import { applyConnectorDestinationPolicy, describeConnectorConnection, validateConnectorConnection } from '../src/features/connectors/connector-connections'
import type { DesktopConnectorStoredAuthRecord, DesktopConnectorStoredAuthStore } from '../src/features/connectors/desktop-connector-auth-store'

function credentials(): DesktopConnectorStoredAuthStore {
  const values = new Map<string, DesktopConnectorStoredAuthRecord>()
  return {
    get: async (id) => values.get(id) ?? {},
    set: async (id, value) => { values.set(id, structuredClone(value)); return value },
    clear: async (id) => { values.delete(id) },
  }
}
const first = { id: '11111111-1111-4111-8111-111111111111', name: 'Production', connectorId: 'itop' as const, enabled: true, auth: { baseUrl: 'https://itop.example/team', authToken: 'production-secret' } }
const second = { ...first, id: '22222222-2222-4222-8222-222222222222', name: 'Staging', auth: { baseUrl: 'https://staging.example', authToken: 'staging-secret' } }

describe('named connector credentials', () => {
  it('preserves concurrent saves from separate store instances that share credentials', async () => {
    const backing = credentials()
    const firstStore = new ConnectorConnectionStore(backing)
    const secondStore = new ConnectorConnectionStore(backing)
    await Promise.all([firstStore.save(first), secondStore.save(second)])
    const reloadedStore = new ConnectorConnectionStore(backing)
    const reloaded = await reloadedStore.list()
    expect(reloaded.find((row) => row.id === first.id)?.auth.authToken).toBe('production-secret')
    expect(reloaded.find((row) => row.id === second.id)?.auth.authToken).toBe('staging-secret')
    await firstStore.remove(first.id)
    // The store stamps a revision on save; everything the engineer entered must be unchanged.
    expect(await reloadedStore.list()).toMatchObject([second])
  })

  it('does not return credentials or misrepresent a missing connector as configured', () => {
    const descriptor = describeConnectorConnection(first)
    expect(descriptor.availability).toBe('connector_unavailable')
    expect(descriptor.target).toBe('https://itop.example/team')
    expect(JSON.stringify(descriptor)).not.toContain('production-secret')
    expect(descriptor).not.toHaveProperty('auth')
  })

  it('describes username/password auth without exposing either credential', () => {
    const basicAuthConnection = {
      ...first,
      auth: { baseUrl: 'https://itop.example', username: 'sandbox-user', password: 'sandbox-password' },
    }
    expect(validateConnectorConnection(basicAuthConnection)).toEqual(basicAuthConnection)
    const descriptor = describeConnectorConnection(basicAuthConnection)
    expect(descriptor.authMode).toBe('username_password')
    expect(JSON.stringify(descriptor)).not.toContain('sandbox-user')
    expect(JSON.stringify(descriptor)).not.toContain('sandbox-password')
  })

  it('rejects ambiguous names and keeps the queue usable after rejection', async () => {
    const store = new ConnectorConnectionStore(credentials())
    await store.save(first)
    await expect(store.save({ ...second, name: 'PRODUCTION' })).rejects.toThrow('already exists')
    await store.save(second)
    expect(await store.list()).toHaveLength(2)
  })

  it('rejects endpoints that would expose credentials in a preview', () => {
    for (const baseUrl of ['https://user:password@itop.example', 'https://itop.example?token=secret', 'file:///tmp/itop']) {
      expect(() => validateConnectorConnection({ ...first, auth: { ...first.auth, baseUrl } })).toThrow()
    }
  })
})

it('keeps linked instance identity immutable while allowing credential rotation', async () => {
  const store = new ConnectorConnectionStore(credentials())
  await store.save(first)
  await expect(store.save({ ...first, auth: second.auth })).rejects.toThrow('new named connection')
  await store.save({ ...first, auth: { ...first.auth, authToken: 'rotated' } })
  expect((await store.list())[0].auth.authToken).toBe('rotated')
})
it('reports unavailable destinations using the host exact-instance allowlist', () => {
  const connection = { ...describeConnectorConnection(first), availability: 'configured' as const }
  expect(applyConnectorDestinationPolicy(connection, {}).availability).toBe('destination_blocked')
  expect(applyConnectorDestinationPolicy(connection, { itop: 'https://itop.example/team/' }).availability).toBe('configured')
  expect(applyConnectorDestinationPolicy(connection, { itop: 'https://itop.example' }).availability).toBe('destination_blocked')
})
