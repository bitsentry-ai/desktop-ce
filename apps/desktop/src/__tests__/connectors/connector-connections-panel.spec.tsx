// @vitest-environment jsdom

import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import userEvent from '@testing-library/user-event'
import type { ConnectorConnection, ConnectorConnectionInput } from '@bitsentry-ce/core/features/connectors'
import { describeConnectorConnection } from '@bitsentry-ce/core/features/connectors'
import type { ConnectorDescriptor } from '@bitsentry-ce/components/services/contracts'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { spyOnTranslation } from '../helpers/spyOnTranslation'

spyOnTranslation((key, values) => values?.field === undefined ? key : `${key}:${String(values.field)}`)

import { ConnectorConnectionInputError, ConnectorConnectionsPanel, type ConnectorConnectionsPort } from '@bitsentry-ce/components/connectors/ConnectorConnectionsPanel'

beforeAll(() => {
  // Radix Select needs pointer capture and scrolling, which jsdom does not provide.
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => undefined
  Element.prototype.releasePointerCapture = () => undefined
  Element.prototype.scrollIntoView = () => undefined
})

afterEach(cleanup)

function render(ui: ReactElement) {
  return rtlRender(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>)
}

/** A ticketing connector that is not iTop: the form must be built from what the connector declares. */
const ticketing: ConnectorDescriptor = {
  id: 'acme.tickets',
  name: 'Acme tickets',
  version: '1.0.0',
  description: 'Example ticketing connector',
  metadata: {
    persistence: {
      configVersion: 3,
      destinationField: 'serviceUrl',
      configFields: [
        { key: 'serviceUrl', label: 'Service URL', type: 'string', required: true },
        { key: 'project', label: 'Project key', type: 'string', required: false },
        { key: 'mapping', label: 'Field mapping', type: 'json', required: false },
      ],
      resources: [{ type: 'issue', stateVersion: 1, readActionId: 'read_issue' }],
      eventChannels: [],
    },
  },
  auth: {
    fields: [
      { key: 'apiToken', label: 'API token', type: 'string', required: false, secret: true },
      { key: 'username', label: 'User name', type: 'string', required: false },
    ],
  },
  actions: [],
}

/** A connector that accepts either a token or a username and password, declared as alternative credential sets. */
const helpdesk: ConnectorDescriptor = {
  ...ticketing,
  id: 'acme.helpdesk',
  name: 'Acme helpdesk',
  auth: {
    requiredSets: [['token'], ['login', 'secret']],
    fields: [
      { key: 'legacyUrl', label: 'Legacy URL', type: 'string', required: false },
      { key: 'token', label: 'Token', type: 'string', required: false, secret: true },
      { key: 'login', label: 'Login', type: 'string', required: false },
      { key: 'secret', label: 'Secret', type: 'string', required: false, secret: true },
    ],
  },
}

const withoutPersistence: ConnectorDescriptor = { ...ticketing, id: 'acme.legacy', name: 'Acme legacy', metadata: {} }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((finish, fail) => { resolve = finish; reject = fail })
  return { promise, resolve, reject }
}

function describeRows(rows: ConnectorConnectionInput[]): ConnectorConnection[] {
  return rows.map((row) => describeConnectorConnection(row, ticketing as never))
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function save() {
  fireEvent.click(screen.getByRole('button', { name: 'settings.connectorConnections.save' }))
}

async function openAddForm() {
  fireEvent.click((await screen.findAllByRole('button', { name: 'settings.connectorConnections.connectTo' }))[0])
}

async function choose(label: string, option: string) {
  const user = userEvent.setup()
  await user.click(screen.getByLabelText(label))
  await user.click(await screen.findByRole('option', { name: option }))
}

function createConnectionService(connectors: ConnectorDescriptor[] = [ticketing, withoutPersistence]) {
  const rows: ConnectorConnectionInput[] = []
  const service: ConnectorConnectionsPort = {
    list: async () => describeRows(rows),
    listConnectors: async () => connectors,
    save: async (connection) => {
      const index = rows.findIndex((row) => row.id === connection.id)
      if (index === -1) rows.push(connection)
      else rows[index] = connection
    },
    remove: async (id) => {
      const index = rows.findIndex((row) => row.id === id)
      if (index !== -1) rows.splice(index, 1)
    },
  }
  return { rows, service }
}

const storedConnection: ConnectorConnectionInput = {
  id: '33333333-3333-4333-8333-333333333333', name: 'Disabled', connectorId: ticketing.id, enabled: false,
  configVersion: 3, config: { serviceUrl: 'https://tickets.example/api', project: 'OPS' }, auth: { apiToken: 'stored-token' },
}

describe('ConnectorConnectionsPanel', () => {
  it('keeps query caches apart for different connection services', async () => {
    const first = createConnectionService()
    first.rows.push({ ...storedConnection, name: 'First service' })
    const second = createConnectionService()
    second.rows.push({ ...storedConnection, id: '55555555-5555-4555-8555-555555555555', name: 'Second service' })
    const client = new QueryClient()
    rtlRender(<QueryClientProvider client={client}>
      <ConnectorConnectionsPanel service={first.service} />
      <ConnectorConnectionsPanel service={second.service} />
    </QueryClientProvider>)

    expect(await screen.findByText('First service')).toBeTruthy()
    expect(await screen.findByText('Second service')).toBeTruthy()
    expect(first.rows).toHaveLength(1)
    expect(second.rows).toHaveLength(1)
  })

  it('shows a loading state, then the form for the first eligible connector', async () => {
    const connectors = deferred<ConnectorDescriptor[]>()
    const { service } = createConnectionService()
    render(<ConnectorConnectionsPanel service={{ ...service, listConnectors: () => connectors.promise }} />)

    expect(screen.getByRole('status').textContent).toBe('settings.connectorConnections.loading')
    expect(screen.queryByRole('button', { name: 'settings.connectorConnections.save' })).toBeNull()
    await act(async () => { connectors.resolve([ticketing]) })

    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    await openAddForm()
    expect(screen.getByLabelText('settings.connectorConnections.connector').textContent).toBe('Acme tickets')
    expect((screen.getByRole('button', { name: 'settings.connectorConnections.save' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('explains an empty connector list and shows the host next step instead of a blank form', async () => {
    const { service } = createConnectionService([withoutPersistence])
    render(<ConnectorConnectionsPanel service={service} emptyAction={<a href="/app-settings#connectors">Open connectors</a>} />)

    expect(await screen.findByText('settings.connectorConnections.emptyTitle')).toBeTruthy()
    expect(screen.getByText('settings.connectorConnections.emptyDescription')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open connectors' }).getAttribute('href')).toBe('/app-settings#connectors')
    expect(screen.queryByLabelText('settings.connectorConnections.connector')).toBeNull()
    expect(screen.queryByRole('button', { name: 'settings.connectorConnections.save' })).toBeNull()
  })

  it('reports a failed connector load and recovers on retry', async () => {
    let attempts = 0
    const { service } = createConnectionService()
    render(<ConnectorConnectionsPanel service={{
      ...service,
      listConnectors: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('offline')
        return [ticketing]
      },
    }} />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('settings.connectorConnections.loadFailed')
    expect(screen.queryByLabelText('settings.connectorConnections.connector')).toBeNull()
    fireEvent.click(within(alert).getByRole('button', { name: 'settings.connectorConnections.retry' }))

    await openAddForm()
    expect(await screen.findByLabelText('settings.connectorConnections.connector')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the add form closed while connections load and after existing ones arrive', async () => {
    const list = deferred<ConnectorConnection[]>()
    const { service } = createConnectionService()
    render(<ConnectorConnectionsPanel service={{ ...service, list: () => list.promise }} />)

    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    expect(screen.queryByRole('region', { name: 'settings.connectorConnections.addHeading' })).toBeNull()
    expect(screen.queryByLabelText('settings.connectorConnections.name')).toBeNull()

    await act(async () => { list.resolve(describeRows([{ ...storedConnection, enabled: true }])) })

    const connections = await screen.findByRole('region', { name: 'settings.connectorConnections.connectionsHeading' })
    expect(within(connections).getByText('Disabled')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'settings.connectorConnections.addHeading' })).toBeNull()
    expect(screen.queryByLabelText('settings.connectorConnections.name')).toBeNull()
  })

  it('offers only connectors that declare a connection contract', async () => {
    const { service } = createConnectionService([ticketing, withoutPersistence, helpdesk])
    render(<ConnectorConnectionsPanel service={service} />)
    await openAddForm()
    await screen.findByLabelText('settings.connectorConnections.connector')

    await userEvent.setup().click(screen.getByLabelText('settings.connectorConnections.connector'))
    expect(await screen.findByRole('option', { name: 'Acme tickets' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Acme helpdesk' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: 'Acme legacy' })).toBeNull()
  })

  it('keeps a saved connection visible when the initial list request resolves late', async () => {
    const initialList = deferred<ConnectorConnection[]>()
    const saved: ConnectorConnectionInput[] = []
    let isInitialList = true
    const service: ConnectorConnectionsPort = {
      list: () => {
        if (isInitialList) {
          isInitialList = false
          return initialList.promise
        }
        return Promise.resolve(describeRows(saved))
      },
      listConnectors: async () => [ticketing],
      save: async (connection) => { saved.push(connection) },
      remove: async () => undefined,
    }

    render(<ConnectorConnectionsPanel service={service} startNew />)
    await screen.findByLabelText('Service URL')
    fill('settings.connectorConnections.name', 'Production')
    fill('Service URL', 'https://tickets.example/api')
    save()

    expect((await screen.findByText('tickets.example/api')).getAttribute('title')).toBe('https://tickets.example/api')
    await act(async () => { initialList.resolve([]) })
    await waitFor(() => expect(screen.getByText('tickets.example/api')).toBeTruthy())
  })

  it('builds the form from the connector contract and saves settings apart from credentials', async () => {
    const { rows, service } = createConnectionService()
    render(<ConnectorConnectionsPanel service={service} />)
    await openAddForm()
    await screen.findByLabelText('Service URL')

    expect(screen.getByLabelText('Field mapping').tagName).toBe('TEXTAREA')
    expect(screen.getByLabelText('API token').getAttribute('type')).toBe('password')
    fill('settings.connectorConnections.name', 'Acme production')
    fill('Service URL', 'https://tickets.example/api')
    fill('Project key', 'OPS')
    fill('Field mapping', '{"priority":"P1"}')
    fill('API token', 'private-token')
    save()

    await waitFor(() => expect(rows).toHaveLength(1))
    expect(rows[0]).toMatchObject({
      connectorId: ticketing.id, enabled: true, configVersion: 3,
      config: { serviceUrl: 'https://tickets.example/api', project: 'OPS', mapping: { priority: 'P1' } },
      auth: { apiToken: 'private-token' },
    })
    expect(rows[0]?.config).not.toHaveProperty('apiToken')
  })

  it('refuses a JSON field that does not parse and names it', async () => {
    const { rows, service } = createConnectionService()
    render(<ConnectorConnectionsPanel service={service} />)
    await openAddForm()
    await screen.findByLabelText('Service URL')
    fill('settings.connectorConnections.name', 'Acme production')
    fill('Service URL', 'https://tickets.example/api')
    fill('Field mapping', '{not json')
    save()

    expect((await screen.findByRole('alert')).textContent).toBe('settings.connectorConnections.invalidJson:Field mapping')
    expect(rows).toHaveLength(0)
  })

  it('shows the reason a host gives for refusing a save, and a generic message otherwise', async () => {
    const { service } = createConnectionService()
    let refusal: Error = new ConnectorConnectionInputError('Mapping: stimuli.close is invalid')
    render(<ConnectorConnectionsPanel service={{ ...service, save: async () => { throw refusal } }} />)
    await openAddForm()
    await screen.findByLabelText('Service URL')
    fill('settings.connectorConnections.name', 'Acme production')
    fill('Service URL', 'https://tickets.example/api')
    save()
    expect((await screen.findByRole('alert')).textContent).toBe('Mapping: stimuli.close is invalid')

    refusal = new Error('database is locked')
    save()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('settings.connectorConnections.saveFailed'))
  })

  it('does not ask for an optional credential that has a default, such as a legacy API base', async () => {
    const docs: ConnectorDescriptor = {
      ...ticketing,
      id: 'acme.docs',
      name: 'Acme docs',
      auth: {
        fields: [
          { key: 'accessToken', label: 'Access token', type: 'string', required: true, secret: true },
          { key: 'apiBase', label: 'Docs API URL', type: 'string', required: false, defaultValue: 'https://docs.example/api' },
        ],
      },
    }
    const { rows, service } = createConnectionService([docs])
    render(<ConnectorConnectionsPanel service={service} />)
    await openAddForm()
    await screen.findByLabelText('Access token')

    expect(screen.queryByLabelText('Docs API URL')).toBeNull()
    fill('settings.connectorConnections.name', 'Docs')
    fill('Service URL', 'https://docs.example/api')
    fill('Access token', 'private-token')
    save()

    await waitFor(() => expect(rows).toHaveLength(1))
    expect(rows[0]?.auth).toEqual({ accessToken: 'private-token' })
  })

  it('offers each declared credential set and sends only the chosen one', async () => {
    const { rows, service } = createConnectionService([helpdesk])
    render(<ConnectorConnectionsPanel service={service} />)
    await openAddForm()
    await screen.findByLabelText('Token')

    expect(screen.queryByLabelText('Legacy URL')).toBeNull()
    expect(screen.queryByLabelText('Login')).toBeNull()
    await choose('settings.connectorConnections.authMethod', 'Login + Secret')
    expect(screen.queryByLabelText('Token')).toBeNull()

    fill('settings.connectorConnections.name', 'Helpdesk')
    fill('Service URL', 'https://helpdesk.example/api')
    fill('Login', 'ops')
    fill('Secret', 'private-secret')
    save()

    await waitFor(() => expect(rows).toHaveLength(1))
    expect(rows[0]?.auth).toEqual({ login: 'ops', secret: 'private-secret' })
  })

  it('shows each connection status and keeps a disabled connection disabled without resending credentials', async () => {
    const { rows, service } = createConnectionService()
    rows.push(storedConnection, { ...storedConnection, id: '44444444-4444-4444-8444-444444444444', name: 'Live', enabled: true })
    render(<ConnectorConnectionsPanel service={service} />)

    const disabledRow = (await screen.findByText('Disabled')).closest('li') as HTMLElement
    const liveRow = screen.getByText('Live').closest('li') as HTMLElement
    expect(within(disabledRow).getByText('settings.connectorConnections.inactive')).toBeTruthy()
    expect(within(liveRow).getByText('settings.connectorConnections.active')).toBeTruthy()

    fireEvent.click(within(disabledRow).getByRole('button', { name: 'settings.connectorConnections.edit' }))
    expect(screen.getByLabelText('Project key')).toHaveProperty('value', 'OPS')
    expect((screen.getByLabelText('Service URL') as HTMLInputElement).disabled).toBe(true)
    fill('settings.connectorConnections.name', 'Renamed')
    save()

    await waitFor(() => expect(rows[0]?.name).toBe('Renamed'))
    expect(rows[0]?.enabled).toBe(false)
    // An empty credential is never sent; the host keeps what is stored.
    expect(rows[0]?.auth).toEqual({})
  })

  it('clears the edit form after deleting its connection so Save cannot recreate it', async () => {
    const { rows, service } = createConnectionService()
    rows.push({ ...storedConnection, enabled: true })
    render(<ConnectorConnectionsPanel service={service} />)

    fireEvent.click(await screen.findByRole('button', { name: 'settings.connectorConnections.edit' }))
    // Remove sits in the row's ⋯ menu.
    fireEvent.keyDown(screen.getByRole('button', { name: 'settings.connectorConnections.moreActions' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.connectorConnections.remove' }))
    fireEvent.click(await screen.findByRole('button', { name: 'settings.connectorConnections.remove' }))
    await waitFor(() => expect(rows).toHaveLength(0))

    await openAddForm()
    fill('settings.connectorConnections.name', 'Replacement')
    fill('Service URL', 'https://replacement.example/api')
    fill('API token', 'replacement-token')
    save()

    await waitFor(() => expect(rows).toHaveLength(1))
    expect(rows[0]?.id).not.toBe(storedConnection.id)
    expect(rows[0]?.name).toBe('Replacement')
  })

  it('lists connections apart from the form that adds one', async () => {
    const { rows, service } = createConnectionService()
    render(<ConnectorConnectionsPanel service={service} />)

    expect(await screen.findByText('settings.connectorConnections.noConnections')).toBeTruthy()
    const list = screen.getByRole('region', { name: 'settings.connectorConnections.connectionsHeading' })
    expect(screen.queryByRole('region', { name: 'settings.connectorConnections.addHeading' })).toBeNull()
    await openAddForm()
    const form = screen.getByRole('region', { name: 'settings.connectorConnections.addHeading' })
    expect(within(form).getByText('settings.connectorConnections.credentialHint')).toBeTruthy()

    fill('settings.connectorConnections.name', 'Acme production')
    fill('Service URL', 'https://tickets.example/api')
    fill('API token', 'private-token')
    save()

    await waitFor(() => expect(rows).toHaveLength(1))
    expect(await within(list).findByText('Acme production')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'settings.connectorConnections.addHeading' })).toBeNull()
  })

  it('keeps optional JSON settings under a collapsed Advanced disclosure, opened for a connection that uses them', async () => {
    const { rows, service } = createConnectionService()
    rows.push({ ...storedConnection, enabled: true, config: { ...storedConnection.config, mapping: { priority: 'P1' } } })
    render(<ConnectorConnectionsPanel service={service} />)

    // With a saved connection the add form opens on demand.
    fireEvent.click((await screen.findAllByRole('button', { name: 'settings.connectorConnections.connectTo' }))[0])
    await screen.findByLabelText('Service URL')
    const advanced = screen.getByText('settings.connectorConnections.advanced').closest('details') as HTMLDetailsElement
    expect(advanced.open).toBe(false)
    expect(advanced.contains(screen.getByLabelText('Field mapping'))).toBe(true)
    expect(advanced.contains(screen.getByLabelText('Service URL'))).toBe(false)

    fireEvent.click(await screen.findByRole('button', { name: 'settings.connectorConnections.edit' }))
    expect(screen.getByText('settings.connectorConnections.advanced').closest('details')).toHaveProperty('open', true)
    expect(screen.getByRole('region', { name: 'settings.connectorConnections.editHeading' })).toBeTruthy()
    expect(screen.getByText('settings.connectorConnections.targetImmutable')).toBeTruthy()
  })

  it('opens a deep-linked connection once and reports when editing ends', async () => {
    const { rows, service } = createConnectionService()
    rows.push({ ...storedConnection, enabled: true })
    const onEditConnectionChange = vi.fn()
    render(<ConnectorConnectionsPanel service={service} editConnectionId={storedConnection.id} onEditConnectionChange={onEditConnectionChange} />)

    await waitFor(() => expect(screen.getByLabelText('settings.connectorConnections.name')).toHaveProperty('value', 'Disabled'))
    fireEvent.click(screen.getByRole('button', { name: 'settings.connectorConnections.cancel' }))

    expect(onEditConnectionChange).toHaveBeenLastCalledWith(null)
    // Ending the edit closes the form; Connect opens an empty one.
    expect(screen.queryByLabelText('settings.connectorConnections.name')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'settings.connectorConnections.connectTo' }))
    expect(screen.getByLabelText('settings.connectorConnections.name')).toHaveProperty('value', '')
  })

  it('focuses the name on a URL new request while the add form is already shown', async () => {
    const { service } = createConnectionService()
    const client = new QueryClient()
    const panel = (startNew: boolean) => <QueryClientProvider client={client}><ConnectorConnectionsPanel service={service} startNew={startNew} /></QueryClientProvider>
    const view = rtlRender(panel(false))
    await openAddForm()
    await screen.findByLabelText('settings.connectorConnections.name')

    view.rerender(panel(true))

    const input = screen.getByLabelText('settings.connectorConnections.name')
    expect(input).toHaveProperty('value', '')
    expect(document.activeElement).toBe(input)
  });

  it('focuses a fresh name input when a URL new-connection request replaces an editor', async () => {
    const { rows, service } = createConnectionService()
    rows.push({ ...storedConnection, enabled: true })
    const client = new QueryClient()
    const panel = (startNew: boolean) => <QueryClientProvider client={client}><ConnectorConnectionsPanel service={service} startNew={startNew} /></QueryClientProvider>
    const view = rtlRender(panel(false))

    fireEvent.click(await screen.findByRole('button', { name: 'settings.connectorConnections.edit' }))
    expect(screen.getByLabelText('settings.connectorConnections.name')).toHaveProperty('value', 'Disabled')
    view.rerender(panel(true))

    const input = screen.getByLabelText('settings.connectorConnections.name')
    expect(input).toHaveProperty('value', '')
    expect(document.activeElement).toBe(input)
  });

  it('focuses the name input when adding after an existing connection editor', async () => {
    const { rows, service } = createConnectionService()
    rows.push({ ...storedConnection, enabled: true })
    render(<ConnectorConnectionsPanel service={service} />)

    fireEvent.click(await screen.findByRole('button', { name: 'settings.connectorConnections.edit' }))
    expect(screen.getByLabelText('settings.connectorConnections.name')).toHaveProperty('value', 'Disabled')
    fireEvent.click(screen.getByRole('button', { name: 'settings.connectorConnections.cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'settings.connectorConnections.connectTo' }))

    const input = screen.getByLabelText('settings.connectorConnections.name')
    expect(input).toHaveProperty('value', '')
    expect(document.activeElement).toBe(input)
  });

  it('opens the add form from the catalog once connections exist, and cancels it', async () => {
    const { rows, service } = createConnectionService()
    rows.push({ ...storedConnection, enabled: true })
    render(<ConnectorConnectionsPanel service={service} />)

    const add = await screen.findByRole('button', { name: 'settings.connectorConnections.connectTo' })
    expect(screen.queryByLabelText('settings.connectorConnections.name')).toBeNull()
    fireEvent.click(add)
    expect(screen.getByRole('region', { name: 'settings.connectorConnections.addHeading' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'settings.connectorConnections.connectTo' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'settings.connectorConnections.cancel' }))
    expect(screen.queryByLabelText('settings.connectorConnections.name')).toBeNull()
  })
})
