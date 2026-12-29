// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ConnectorActionPoliciesPort, ConnectorActionPolicy } from '@bitsentry-ce/components/services/contracts'
import { ConnectorPermissions } from '@bitsentry-ce/components/settings/ConnectorPermissions'
import { spyOnTranslation } from '../helpers/spyOnTranslation'

spyOnTranslation((key, values) => values?.action ? `${key}:${String(values.action)}` : key)
const originalScrollIntoView = Element.prototype.scrollIntoView
beforeAll(() => { Element.prototype.scrollIntoView = vi.fn() })
afterAll(() => { Element.prototype.scrollIntoView = originalScrollIntoView })
afterEach(cleanup)
const key = (suffix: string) => `settings.connectorPermissions.${suffix}`
const policy = (riskLevel: 'read' | 'write', overrides: Partial<ConnectorActionPolicy> = {}): ConnectorActionPolicy => ({
  actionId: 'action', riskLevel, mode: riskLevel === 'read' ? 'allow' : 'approve', approverUserIds: [], hardDenied: false, ...overrides,
})
async function open(service: ConnectorActionPoliciesPort) {
  const view = render(<QueryClientProvider client={new QueryClient()}><ConnectorPermissions connectionId="connection" service={service} /></QueryClientProvider>)
  const details = view.container.querySelector('details')!
  details.open = true
  fireEvent(details, new Event('toggle'))
  await screen.findByRole('table')
}
async function choices() {
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' })
  return (await screen.findAllByRole('option')).map((item) => item.textContent)
}

describe('connection action permissions', () => {
  it('saves selected approvers and displays the server error on that row', async () => {
    const received: unknown[] = []
    await open({
      canEdit: true,
      list: async () => [policy('write')],
      save: async (input) => {
        received.push(input)
        throw new Error('Approvers must be active users in this organization')
      },
      listUsers: async () => [{ id: 7, name: 'Pat', email: 'pat@example.com' }],
    })
    await choices()
    fireEvent.click(screen.getByRole('option', { name: key('restricted') }))
    expect((screen.getByRole('button', { name: key('save') }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /Pat/ }))
    fireEvent.click(screen.getByRole('button', { name: key('save') }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Approvers must be active users in this organization')
    expect(received).toEqual([{ connectionId: 'connection', actionId: 'action', mode: 'restricted', approverUserIds: [7] }])
  })

  it('does not show the previous connection policies while the new connection loads', async () => {
    const policyOne = policy('read', { actionId: 'read-one' })
    const policyTwo = policy('read', { actionId: 'read-two' })
    let resolveTwo!: (rows: ConnectorActionPolicy[]) => void
    const service: ConnectorActionPoliciesPort = {
      canEdit: true,
      list: async (connectionId: string) => {
        if (connectionId === 'one') return [policyOne]
        return new Promise<ConnectorActionPolicy[]>((resolve) => { resolveTwo = resolve })
      },
      save: async () => ({ ok: true as const }),
      listUsers: async () => [],
    }
    const queryClient = new QueryClient()
    const view = render(<QueryClientProvider client={queryClient}><ConnectorPermissions connectionId="one" service={service} /></QueryClientProvider>)
    const details = view.container.querySelector('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    await screen.findByRole('table')
    expect(screen.getAllByText('read-one').length).toBeGreaterThan(0)

    view.rerender(<QueryClientProvider client={queryClient}><ConnectorPermissions connectionId="two" service={service} /></QueryClientProvider>)

    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByText('read-one')).toBeNull()
    expect(screen.getByRole('status')).toBeTruthy()

    await act(async () => { resolveTwo([policyTwo]) })

    expect(await screen.findByRole('table')).toBeTruthy()
    expect(screen.getAllByText('read-two').length).toBeGreaterThan(0)
  })
})
