// @vitest-environment jsdom

import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { spyOnIncidentTranslation } from './helpers/spyOnIncidentTranslation'

spyOnIncidentTranslation()

import {
  IntegrationDeliveriesView,
  type IntegrationDelivery,
  type IntegrationDeliveriesPort,
} from '@bitsentry-ce/components/investigation/IntegrationDeliveriesView'

afterEach(cleanup)

const label = (suffix: string) => `incidents.deliveries.${suffix}`
const delivery = (overrides: Partial<IntegrationDelivery> = {}): IntegrationDelivery => ({
  id: '11111111-1111-4111-8111-111111111111', eventId: 'evt-change-0001', channel: 'itop:changes', state: 'succeeded', externalId: null, updatedAt: '2026-10-01T00:00:00.000Z', ...overrides,
})
const failedChange = (overrides: Partial<IntegrationDelivery> = {}) => delivery({ state: 'failed', ...overrides })
const uncertainCreate = (overrides: Partial<IntegrationDelivery> = {}) =>
  delivery({ id: '22222222-2222-4222-8222-222222222222', eventId: 'evt-create-0001', channel: 'itop:create', state: 'uncertain', ...overrides })

const heldCreate = (overrides: Partial<IntegrationDelivery> = {}) => uncertainCreate({
  id: '33333333-3333-4333-8333-333333333333', eventId: 'evt-held-0001', state: 'held', title: 'Disk full on db-1', priority: 'MEDIUM',
  decision: { outcome: 'hold', reasons: ['priority_not_accepted', 'repeat_in_window'], policyVersion: 'abc123', source: 'wazuh', repeatCount: 2, previousEventId: 'evt-earlier-0001', windowMinutes: 60 },
  override: null, ...overrides,
})
/** The server's deliveries: recovery changes the stored rows, and the view reads them again. */
function fakeServer(initial: IntegrationDelivery[]) {
  const server = { rows: initial }
  const patch = (id: string, change: Partial<IntegrationDelivery>) => { server.rows = server.rows.map((row) => row.id === id ? { ...row, ...change } : row) }
  const override = (action: 'authorized' | 'dismissed', reason: string) => ({ action, reason, at: '2026-10-15T10:00:00.000Z' })
  const port: IntegrationDeliveriesPort = {
    list: async () => server.rows,
    retry: async (_threadId, id) => { patch(id, { state: 'succeeded' }) },
    reconcile: async (_threadId, id, externalId, confirmed) => {
      if (!confirmed) throw new Error('Not confirmed')
      patch(id, { state: 'reconciled', externalId })
    },
    authorize: async (_threadId, id, reason) => { patch(id, { state: 'succeeded', override: override('authorized', reason) }) },
    dismiss: async (_threadId, id, reason) => { patch(id, { state: 'dismissed', override: override('dismissed', reason) }) },
  }
  return { server, port }
}

/** The rail owns the rows and hands them down; a recovery refreshes them from the port. */
function Harness({ port, initial, disabled }: { port: IntegrationDeliveriesPort; initial: IntegrationDelivery[]; disabled: boolean }) {
  const [rows, setRows] = useState(initial)
  const refresh = async () => { setRows(await port.list('thread-1')) }
  return <>
    <button type="button" onClick={() => { void refresh() }}>poll</button>
    <IntegrationDeliveriesView threadId="thread-1" rows={rows} failed={false} disabled={disabled} service={port} onRefresh={refresh} />
  </>
}
function renderView(rows: IntegrationDelivery[], disabled = false) {
  const { server, port } = fakeServer(rows)
  render(<Harness port={port} initial={rows} disabled={disabled} />)
  return server
}
const poll = () => { fireEvent.click(screen.getByRole('button', { name: 'poll' })) }
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name: label(name) })
const idField = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'incidents.integrationWrites.externalId' })
const confirmBox = () => screen.getByRole<HTMLInputElement>('checkbox', { name: /incidents\.integrationWrites\.inspected/ })
const reasonField = () => screen.getByRole('textbox', { name: label('reasonLabel') })

describe('the deliveries view', () => {
  it('offers no recovery for a delivery that is fine or still processing', () => {
    renderView([delivery(), delivery({ id: 'p', eventId: 'evt-p', state: 'processing' })])

    expect(screen.queryByRole('button', { name: label('retry') })).toBeNull()
    expect(screen.queryByRole('button', { name: label('reconcile') })).toBeNull()
  })

  it('shows the deliveries of an archived conversation but cannot act on them', () => {
    renderView([failedChange(), uncertainCreate()], true)

    expect(button('retry').disabled).toBe(true)
    expect(idField().disabled).toBe(true)
    expect(confirmBox().disabled).toBe(true)
    expect(button('reconcile').disabled).toBe(true)
  })
})

describe('reconciling an uncertain creation', () => {
  it('cannot be confirmed until the ID is entered and the inspection is confirmed, and then stores the trimmed ID', async () => {
    const server = renderView([uncertainCreate()])

    expect(button('reconcile').disabled).toBe(true)
    fireEvent.change(idField(), { target: { value: '  4711 ' } })
    expect(button('reconcile').disabled).toBe(true)
    fireEvent.click(confirmBox())
    fireEvent.click(button('reconcile'))

    await waitFor(() => { expect(server.rows).toEqual([uncertainCreate({ state: 'reconciled', externalId: '4711' })]) })
  })

  it('uses the ID iTop returned, not an earlier typed value, once the list reports it', async () => {
    const server = renderView([uncertainCreate()])
    fireEvent.change(idField(), { target: { value: '999' } })
    fireEvent.click(confirmBox())

    server.rows = [uncertainCreate({ externalId: '4711' })]
    poll()
    await screen.findByText('iTop returned ticket ID 4711.')

    expect(confirmBox().checked).toBe(false)
    fireEvent.click(confirmBox())
    fireEvent.click(button('reconcile'))
    await waitFor(() => { expect(server.rows).toEqual([uncertainCreate({ state: 'reconciled', externalId: '4711' })]) })
  })

  it('does not keep an old confirmation when the delivery has changed since it was given', async () => {
    const server = renderView([uncertainCreate({ externalId: '4711' })])
    fireEvent.click(confirmBox())
    expect(button('reconcile').disabled).toBe(false)

    server.rows = [uncertainCreate({ externalId: '4712' })]
    poll()
    await screen.findByText('iTop returned ticket ID 4712.')

    expect(confirmBox().checked).toBe(false)
    expect(button('reconcile').disabled).toBe(true)
  })
})

describe('a ticket creation held by the triage policy', () => {
  it('cannot be authorized or dismissed until the engineer gives a reason', () => {
    renderView([heldCreate()])
    expect(button('authorize').disabled).toBe(true)
    expect(button('dismiss').disabled).toBe(true)

    fireEvent.change(reasonField(), { target: { value: 'too short' } })
    expect(button('authorize').disabled).toBe(true)
    expect(button('dismiss').disabled).toBe(true)

    fireEvent.change(reasonField(), { target: { value: 'Customer confirmed the outage' } })
    expect(button('authorize').disabled).toBe(false)
    expect(button('dismiss').disabled).toBe(false)
  })

  it.each([['authorize', 'authorized'], ['dismiss', 'dismissed']])('stores the trimmed reason on %s', async (action, stored) => {
    const server = renderView([heldCreate()])
    fireEvent.change(reasonField(), { target: { value: '  Customer confirmed the outage  ' } })

    fireEvent.click(button(action))

    await waitFor(() => { expect(server.rows[0]?.override).toMatchObject({ action: stored, reason: 'Customer confirmed the outage' }) })
    await waitFor(() => { expect(screen.queryByRole('button', { name: label('authorize') })).toBeNull() })
  })
})
