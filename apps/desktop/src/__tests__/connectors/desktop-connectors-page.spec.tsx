// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConnectorDescriptor } from '@bitsentry-ce/components/services/contracts'
import { spyOnTranslation } from '../helpers/spyOnTranslation'
import { spyOnRelativeTime } from '../helpers/spyOnRelativeTime'
import * as DataSourcesManagerModule from '@bitsentry-ce/components/connectors/DataSourcesManager'

spyOnRelativeTime()
spyOnTranslation((key) => key)

vi.hoisted(() => {
  // The navbar decides at import time whether it runs in Desktop.
  ;(window as { bitsentry?: unknown }).bitsentry = {}
})

vi.spyOn(DataSourcesManagerModule, 'default').mockReturnValue(<div>connector management</div>)

import Navbar, { installNavbar } from '@bitsentry-ce/components/layout/Navbar'
import DesktopConnectorsPage from '@bitsentry-ce/components/desktop/DesktopConnectorsPage'
import { ConnectorsSettingsSection } from '@bitsentry-ce/components/settings/ConnectorsSettingsSection'
import { BitsentryServicesProvider } from '@bitsentry-ce/components/services/context'

let stopNavbar: (() => void) | undefined

afterEach(() => {
  cleanup()
  stopNavbar?.()
  stopNavbar = undefined
})

const itopLike: ConnectorDescriptor = {
  id: 'acme.tickets', name: 'Acme tickets', version: '1.0.0', description: '',
  metadata: { persistence: { configVersion: 1, destinationField: 'endpoint', configFields: [{ key: 'endpoint', label: 'Instance URL', type: 'string', required: true }], resources: [], eventChannels: [] } },
  auth: { fields: [{ key: 'token', label: 'Token', type: 'string', required: true, secret: true }] },
  actions: [],
}

function services(connectors: ConnectorDescriptor[]) {
  return {
    runtime: {
      getAuthSession: () => ({ user: { id: 1, email: 'qa@example.com' }, isAuthenticated: true, isLoading: false }),
      logout: vi.fn(), navigate: vi.fn(), getConnectionStatus: () => true,
    },
    runbooks: {} as never,
    incidents: { listThreads: vi.fn(async () => ({ threads: [], total: 0 })) },
    connectors: {
      list: vi.fn(async () => connectors),
      listConnections: vi.fn(async () => []),
      saveConnection: vi.fn(async () => undefined),
      removeConnection: vi.fn(async () => undefined),
    },
  } as never
}

function renderAt(path: string, element: React.ReactNode, connectors: ConnectorDescriptor[] = []) {
  const queryClient = new QueryClient()
  const servicePorts = services(connectors)
  const navbar = installNavbar(queryClient, servicePorts)
  stopNavbar = navbar.dispose
  navbar.navigate(path, '')
  return render(
    <QueryClientProvider client={queryClient}>
      <BitsentryServicesProvider services={servicePorts}>
        <MemoryRouter initialEntries={[path]}>{element}</MemoryRouter>
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  )
}

describe('Desktop Connectors page', () => {
  it('is a top-level navbar entry in Desktop', () => {
    renderAt('/incidents', <Navbar />)

    const link = screen.getByRole('link', { name: 'navigation.navbar.connectors' })
    expect(link.getAttribute('href')).toBe('/connectors')
  })

  it('manages connections through the local connector services', async () => {
    renderAt('/connectors', <DesktopConnectorsPage />, [itopLike])

    fireEvent.click((await screen.findAllByRole('button', { name: 'settings.connectorConnections.connectTo' }))[0])
    expect(await screen.findByLabelText('Instance URL')).toBeTruthy()
    expect(screen.getByLabelText('settings.connectorConnections.connector').textContent).toBe('Acme tickets')
  })

  it('points to connector settings when no installed connector supports connections', async () => {
    renderAt('/connectors', <DesktopConnectorsPage />)

    expect(await screen.findByText('settings.connectorConnections.emptyTitle')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'settings.connectorConnections.openConnectors' }).getAttribute('href')).toBe('/app-settings#connectors')
  })

  it('leaves only connector management in Settings', () => {
    renderAt('/app-settings', <ConnectorsSettingsSection />, [itopLike])

    expect(screen.getByText('connector management')).toBeTruthy()
    expect(screen.queryByText('settings.connectorConnections.title')).toBeNull()
  })
})
