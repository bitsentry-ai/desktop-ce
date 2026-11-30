// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { IntegrationActionPoliciesPort, IntegrationActionPolicy } from '@bitsentry-ce/components/services/contracts'
import { IntegrationPermissions } from '@bitsentry-ce/components/settings/IntegrationPermissions'

const mocks = vi.hoisted(() => ({ t: (key: string, values?: { action?: string }) => values?.action ? `${key}:${values.action}` : key }))
vi.mock('@bitsentry-ce/i18n', () => ({ useTranslation: () => ({ t: mocks.t }) }))
const originalScrollIntoView = Element.prototype.scrollIntoView
beforeAll(() => { Element.prototype.scrollIntoView = vi.fn() })
afterAll(() => { Element.prototype.scrollIntoView = originalScrollIntoView })
afterEach(cleanup)
const key = (suffix: string) => `settings.integrationPermissions.${suffix}`
const policy = (riskLevel: 'read' | 'write', overrides: Partial<IntegrationActionPolicy> = {}): IntegrationActionPolicy => ({
  actionId: 'action', riskLevel, mode: riskLevel === 'read' ? 'allow' : 'approve', approverUserIds: [], hardDenied: false, ...overrides,
})
function port(row: IntegrationActionPolicy, canEdit = true): IntegrationActionPoliciesPort {
  return { canEdit, list: vi.fn(async () => [row]), save: vi.fn(async () => undefined), listUsers: vi.fn(async () => [{ id: 7, name: 'Pat', email: 'pat@example.com' }]) }
}
async function open(service: IntegrationActionPoliciesPort) {
  const view = render(<IntegrationPermissions connectionId="connection" service={service} />)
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
    const service = port(policy('write'))
    vi.mocked(service.save).mockRejectedValue(new Error('Approvers must be active users in this organization'))
    await open(service)
    await choices()
    fireEvent.click(screen.getByRole('option', { name: key('restricted') }))
    expect((screen.getByRole('button', { name: key('save') }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /Pat/ }))
    fireEvent.click(screen.getByRole('button', { name: key('save') }))
    await waitFor(() => { expect(service.save).toHaveBeenCalledWith({ connectionId: 'connection', actionId: 'action', mode: 'restricted', approverUserIds: [7] }) })
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Approvers must be active users in this organization')
  })

  it('does not show the previous connection policies while the new connection loads', async () => {
    const policyOne = policy('read', { actionId: 'read-one' })
    const policyTwo = policy('read', { actionId: 'read-two' })
    let resolveTwo!: (rows: IntegrationActionPolicy[]) => void
    const service: IntegrationActionPoliciesPort = {
      canEdit: true,
      list: vi.fn(async (connectionId: string) => {
        if (connectionId === 'one') return [policyOne]
        return new Promise<IntegrationActionPolicy[]>((resolve) => { resolveTwo = resolve })
      }),
      save: vi.fn(async () => undefined),
      listUsers: vi.fn(async () => []),
    }
    const view = render(<IntegrationPermissions connectionId="one" service={service} />)
    const details = view.container.querySelector('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    await screen.findByRole('table')
    expect(screen.getAllByText('read-one').length).toBeGreaterThan(0)

    view.rerender(<IntegrationPermissions connectionId="two" service={service} />)

    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByText('read-one')).toBeNull()
    expect(screen.getByRole('status')).toBeTruthy()

    await act(async () => { resolveTwo([policyTwo]) })

    expect(await screen.findByRole('table')).toBeTruthy()
    expect(screen.getAllByText('read-two').length).toBeGreaterThan(0)
  })
})
