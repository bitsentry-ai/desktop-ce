// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginDescriptor, PluginsServicePort } from '@bitsentry-ce/components/services/contracts'
import { spyOnTranslation } from '../helpers/spyOnTranslation'
import { spyOnRelativeTime } from '../helpers/spyOnRelativeTime'
import * as DataSourcesManagerModule from '@bitsentry-ce/components/integrations/DataSourcesManager'

spyOnRelativeTime()
spyOnTranslation((key, options) => typeof options?.reason === 'string' ? `${key}:${options.reason}` : key)

vi.hoisted(() => {
  // The navbar decides at import time whether it runs in Desktop.
  ;(window as { bitsentry?: unknown }).bitsentry = {}
})

vi.spyOn(DataSourcesManagerModule, 'default').mockReturnValue(<div>plugin management</div>)

import Navbar, { installNavbar } from '@bitsentry-ce/components/layout/Navbar'
import { DamagedPlugins } from '@bitsentry-ce/components/integrations/DamagedPlugins'
import DesktopIntegrationsPage from '@bitsentry-ce/components/desktop/DesktopIntegrationsPage'
import { PluginsSettingsSection } from '@bitsentry-ce/components/settings/PluginsSettingsSection'
import { BitsentryServicesProvider } from '@bitsentry-ce/components/services/context'

let stopNavbar: (() => void) | undefined

afterEach(() => {
  cleanup()
  stopNavbar?.()
  stopNavbar = undefined
})

const itopLike: PluginDescriptor = {
  id: 'acme.tickets', name: 'Acme tickets', version: '1.0.0', description: '',
  metadata: { persistence: { configVersion: 1, destinationField: 'endpoint', configFields: [{ key: 'endpoint', label: 'Instance URL', type: 'string', required: true }], resources: [], eventChannels: [] } },
  auth: { fields: [{ key: 'token', label: 'Token', type: 'string', required: true, secret: true }] },
  actions: [],
}

function services(plugins: PluginDescriptor[], overrides: Partial<PluginsServicePort> = {}) {
  return {
    runtime: {
      getAuthSession: () => ({ user: { id: 1, email: 'qa@example.com' }, isAuthenticated: true, isLoading: false }),
      logout: vi.fn(), navigate: vi.fn(), getConnectionStatus: () => true,
    },
    runbooks: {} as never,
    incidents: { listThreads: vi.fn(async () => ({ threads: [], total: 0 })) },
    plugins: {
      list: vi.fn(async () => plugins),
      listConnections: vi.fn(async () => []),
      saveConnection: vi.fn(async () => undefined),
      removeConnection: vi.fn(async () => undefined),
      ...overrides,
    },
  } as never
}

function renderAt(path: string, element: React.ReactNode, plugins: PluginDescriptor[] = [], overrides: Partial<PluginsServicePort> = {}) {
  const queryClient = new QueryClient()
  const servicePorts = services(plugins, overrides)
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

describe('Desktop Integrations page', () => {
  it('is a top-level navbar entry in Desktop', () => {
    renderAt('/incidents', <Navbar />)

    const link = screen.getByRole('link', { name: 'navigation.navbar.integrations' })
    expect(link.getAttribute('href')).toBe('/integrations')
  })

  it('manages connections through the local plugin services', async () => {
    renderAt('/integrations', <DesktopIntegrationsPage />, [itopLike])

    expect(await screen.findByLabelText('Instance URL')).toBeTruthy()
    expect(screen.getByLabelText('settings.integrationConnections.plugin').textContent).toBe('Acme tickets')
  })

  it('shows why the host refused a connection, but never a bare error code', async () => {
    const saveConnection = vi.fn()
      .mockRejectedValueOnce(new Error('A connection with that name already exists.'))
      .mockRejectedValueOnce(new Error('upgrade_required'))
    renderAt('/integrations', <DesktopIntegrationsPage />, [itopLike], { saveConnection })
    fireEvent.change(await screen.findByLabelText('Instance URL'), { target: { value: 'https://tickets.example' } })
    const form = screen.getByLabelText('Instance URL').closest('form') as HTMLFormElement

    fireEvent.submit(form)
    expect((await screen.findByRole('alert')).textContent).toBe('settings.integrationConnections.saveFailedReason:A connection with that name already exists.')
    fireEvent.submit(form)
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('settings.integrationConnections.saveFailed') })
  })

  it('lists a damaged plugin with the reason and offers to install it again or remove it', async () => {
    let damaged = [{ id: 'itop', reason: 'name: missing' }]
    const installFromIndex = vi.fn(async () => { throw new Error('offline') })
    const removeDamaged = vi.fn(async () => { damaged = [] })
    renderAt('/app-settings', <DamagedPlugins />, [], { listDamaged: async () => damaged, installFromIndex, removeDamaged })

    expect(await screen.findByText('common.dataSourcesManager.damagedReason:name: missing')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'common.dataSourcesManager.installAgain itop' }))
    await waitFor(() => { expect(installFromIndex).toHaveBeenCalledWith('itop', undefined) })
    const remove = screen.getByRole('button', { name: 'common.dataSourcesManager.removeSource itop' })
    await waitFor(() => { expect(remove).toHaveProperty('disabled', false) })
    fireEvent.click(remove)
    const confirm = await screen.findByRole('button', { name: 'common.dataSourcesManager.removeSource' })
    expect(removeDamaged).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    await waitFor(() => { expect(screen.queryByText('itop')).toBeNull() })
    expect(removeDamaged).toHaveBeenCalledWith('itop')
  })

  it('points to plugin settings when no installed plugin supports connections', async () => {
    renderAt('/integrations', <DesktopIntegrationsPage />)

    expect(await screen.findByText('settings.integrationConnections.emptyTitle')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'settings.integrationConnections.openPlugins' }).getAttribute('href')).toBe('/app-settings#plugins')
  })

  it('leaves only plugin management in Settings', () => {
    renderAt('/app-settings', <PluginsSettingsSection />, [itopLike])

    expect(screen.getByText('plugin management')).toBeTruthy()
    expect(screen.queryByText('settings.integrationConnections.title')).toBeNull()
  })
})
