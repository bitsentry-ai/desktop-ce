// @vitest-environment jsdom

import { useCallback, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { webcrypto } from 'node:crypto'
import {
  IntegrationOperationService,
  type IntegrationOperation,
  type IntegrationOperationStore,
  type IntegrationResource,
  type IntegrationWriteRuntime,
} from '@bitsentry-ce/core/features/plugins'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spyOnIncidentTranslation } from '../helpers/spyOnIncidentTranslation'

spyOnIncidentTranslation()

import IncidentIntegrationsRail, {
  IntegrationsRailTriggers,
  useIntegrationsRailState,
  usePolledActionRows,
  usePolledResourceRows,
} from '@bitsentry-ce/components/investigation/IncidentIntegrationsRail'
import type { IntegrationOperationsPort } from '@bitsentry-ce/components/investigation/IntegrationActionsView'
import type { IntegrationDelivery, IntegrationDeliveriesPort } from '@bitsentry-ce/components/investigation/IntegrationDeliveriesView'
import type { IntegrationResourcesPort } from '@bitsentry-ce/components/investigation/IntegrationSourcesView'
import { BitsentryServicesProvider } from '@bitsentry-ce/components/services/context'
import type { RunbookRecord } from '@bitsentry-ce/components/services/contracts'
import { createRunbookServices } from "../helpers/createRunbookServices";

const connectionId = '11111111-1111-4111-8111-111111111111'
const runbook = {
  id: 'rb-1', title: 'Check uptime', description: '', revisionNumber: 1,
  createdAt: '2026-09-30T00:00:00.000Z', updatedAt: '2026-09-30T00:00:00.000Z',
  actions: [{ id: 'a1', type: 'shell', title: 'Uptime', command: 'uptime' }],
} satisfies RunbookRecord
const services = { runbooks: createRunbookServices({ list: async () => [runbook], getExecution: async () => null, execute: async () => ({ executionId: 'exec-1', resultId: 'result-1' }) }) }

function ticket(overrides: Partial<IntegrationResource> = {}): IntegrationResource {
  return {
    threadId: 'incident-1', connectionId, connectionName: 'Itop Bitsentry', resourceType: 'ticket', externalId: '3',
    url: 'https://itop.example/pages/UI.php?operation=details&class=UserRequest&id=3', title: 'Logon Failure - Unknown user or bad password',
    state: { ref: 'R-000003', status: 'resolved', className: 'UserRequest' }, observedAt: '2026-09-30T09:00:00.000Z', ...overrides,
  }
}
function document_(overrides: Partial<IntegrationResource> = {}): IntegrationResource {
  return {
    threadId: 'incident-1', connectionId, connectionName: 'Team wiki', resourceType: 'document', externalId: 'doc-1',
    url: 'https://outline.example/doc/1', title: 'Sandbox integration read example', state: {}, observedAt: '2026-09-30T08:00:00.000Z', ...overrides,
  }
}
function operation(overrides: Partial<IntegrationOperation> = {}): IntegrationOperation {
  return {
    id: '22222222-2222-4222-8222-222222222222', threadId: 'incident-1', connectionId, connectionName: 'Itop Bitsentry',
    target: 'https://itop.example/webservices/rest.php', pluginId: 'itop', actionId: 'create_object',
    input: { class: 'UserRequest', fields: { title: 'Disposable Sandbox ticket' }, outputFields: 'ref' },
    publicUpdate: false, requiresCloseRequest: false, pluginVersion: '1.0.0', connectionRevision: 'saved-once', ticketOperation: 'create',
    status: 'proposed', createdAt: '2026-09-30T09:00:00.000Z', updatedAt: '2026-09-30T09:00:00.000Z', ...overrides,
  }
}
/** The rail of one conversation, open on its deliveries. */
const deliveriesRail = (threadId: string, deliveries: IntegrationDeliveriesPort) => (
  <QueryClientProvider client={new QueryClient()}>
    <BitsentryServicesProvider services={services}>
      <IncidentIntegrationsRail threadId={threadId} disabled={false} isOpen view="deliveries" onViewChange={() => undefined} onClose={() => undefined} deliveries={deliveries} />
    </BitsentryServicesProvider>
  </QueryClientProvider>
)
const resourcesPort = (rows: { current: IntegrationResource[] }): IntegrationResourcesPort => ({ list: vi.fn(async () => rows.current), select: vi.fn(async () => undefined) })
const delivery = (overrides: Partial<IntegrationDelivery> = {}): IntegrationDelivery => ({
  id: '33333333-3333-4333-8333-333333333333', eventId: 'evt-change-0001', channel: 'itop:changes', state: 'failed', externalId: null, updatedAt: '2026-09-30T09:30:00.000Z', ...overrides,
})
const deliveriesPort = (rows: { current: IntegrationDelivery[] }): IntegrationDeliveriesPort => ({ list: vi.fn(async () => rows.current), retry: vi.fn(async () => undefined), reconcile: vi.fn(async () => undefined) })
const operationsPort = (rows: { current: IntegrationOperation[] }): IntegrationOperationsPort => ({ list: vi.fn(async () => rows.current), approve: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) })

/** An Incident host: its own Runbook rail flag, the two header entry points, the chat composer and the rail. */
function RailHost({ resources, operations, deliveries, threadId = 'incident-1', runbookOpenAtStart = false, disabled = false }: {
  resources?: IntegrationResourcesPort; operations?: IntegrationOperationsPort; deliveries?: IntegrationDeliveriesPort; threadId?: string; runbookOpenAtStart?: boolean; disabled?: boolean
}) {
  const [runbookOpen, setRunbookOpen] = useState(runbookOpenAtStart)
  const closeRunbookRail = useCallback(() => { setRunbookOpen(false) }, [])
  const rail = useIntegrationsRailState({ incidentId: threadId, runbookRailOpen: runbookOpen, closeRunbookRail, resources, operations, deliveries })
  return (
      <BitsentryServicesProvider services={services}>
      <button type="button" aria-pressed={runbookOpen} onClick={() => { setRunbookOpen((open) => !open) }}>Runbook Results</button>
      <button type="button" onClick={() => { void rail.data.deliveryRows.refresh() }}>Refresh deliveries</button>
      <IntegrationsRailTriggers state={rail} />
      <textarea aria-label="Message" />
      <IncidentIntegrationsRail
        threadId={threadId} disabled={disabled} isOpen={rail.open} view={rail.view}
        onViewChange={rail.setView} onClose={rail.close} resources={resources} operations={operations} deliveries={deliveries} data={rail.data}
      />
      </BitsentryServicesProvider>
  )
}

function Host(props: Parameters<typeof RailHost>[0]) {
  const [queryClient] = useState(() => new QueryClient())
  return <QueryClientProvider client={queryClient}><RailHost {...props} /></QueryClientProvider>
}

const railElement = () => document.querySelector('aside') as HTMLElement
const railIsOpen = () => railElement().getAttribute('aria-hidden') === 'false'
const runbookButton = () => screen.getByRole('button', { name: 'Runbook Results' })
const sourcesTrigger = () => screen.findByRole('button', { name: /incidents\.integrationRail\.sources/ })
const deliveriesTrigger = () => screen.findByRole('button', { name: /incidents\.integrationRail\.deliveries/ })
const actionsTrigger = () => screen.findByRole('button', { name: /incidents\.integrationRail\.ticketActions/ })
const tab = (name: 'sources' | 'ticketActions' | 'deliveries') => screen.getByRole('tab', { name: new RegExp(`incidents\\.integrationRail\\.${name}`) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => {
  // jsdom lacks the pointer and scroll APIs the Radix Select uses.
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => undefined
  Element.prototype.releasePointerCapture = () => undefined
  Element.prototype.scrollIntoView = () => undefined
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('the integrations rail beside the Incident chat', () => {
  it('keeps one polling query over time', async () => {
    const port = resourcesPort({ current: [ticket()] })
    render(<Host resources={port} />)
    await waitFor(() => { expect(port.list).toHaveBeenCalledTimes(1) })

    await tick(20_000)

    expect(port.list).toHaveBeenCalledTimes(5)
  })

  it('stays closed until the engineer opens Sources, then stacks the linked resources with the saved-runbook review', async () => {
    render(<Host resources={resourcesPort({ current: [ticket({ selected: true }), document_()] })} />)

    const trigger = await sourcesTrigger()
    expect(railIsOpen()).toBe(false)
    expect(trigger.textContent).toContain('2')

    fireEvent.click(trigger)

    expect(railIsOpen()).toBe(true)
    expect(trigger.getAttribute('aria-pressed')).toBe('true')
    expect(within(railElement()).getByText('2 linked · 1 selected as sources')).toBeTruthy()
    expect(screen.getAllByRole('article').map((card) => card.getAttribute('aria-label'))).toEqual([
      'Logon Failure - Unknown user or bad password',
      'Sandbox integration read example',
    ])
    expect(screen.getByRole('button', { name: 'incidents.integrationResources.sourceSelected' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'incidents.knowledge.executeTitle' })).toBeTruthy()
  })

  it('shows one right panel at a time: the Runbook rail and the integrations rail hide each other', async () => {
    render(<Host resources={resourcesPort({ current: [ticket()] })} />)
    const trigger = await sourcesTrigger()

    fireEvent.click(trigger)
    expect(railIsOpen()).toBe(true)

    fireEvent.click(runbookButton())
    expect(runbookButton().getAttribute('aria-pressed')).toBe('true')
    expect(railIsOpen()).toBe(false)
    expect(trigger.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(trigger)
    expect(runbookButton().getAttribute('aria-pressed')).toBe('false')
    expect(railIsOpen()).toBe(true)

    fireEvent.click(trigger)
    expect(railIsOpen()).toBe(false)
  })

  it('opens Ticket actions once when a proposal arrives, moves focus into it, and does not reopen a dismissed rail', async () => {
    const rows = { current: [] as IntegrationOperation[] }
    render(<Host operations={operationsPort(rows)} />)
    const composer = screen.getByRole('textbox', { name: 'Message' })
    composer.focus()
    await tick(2600)
    expect(railIsOpen()).toBe(false)

    rows.current = [operation({ id: 'first' })]
    await tick(2600)

    expect(railIsOpen()).toBe(true)
    expect(tab('ticketActions').getAttribute('aria-selected')).toBe('true')
    expect(railElement().contains(document.activeElement)).toBe(true)
    expect((await actionsTrigger()).textContent).toContain('1 pending')

    fireEvent.click(screen.getByRole('button', { name: 'incidents.integrationRail.close' }))
    expect(railIsOpen()).toBe(false)
    await tick(5200)
    expect(railIsOpen()).toBe(false)

    rows.current = [operation({ id: 'first' }), operation({ id: 'second', createdAt: '2026-09-30T10:00:00.000Z' })]
    await tick(2600)
    expect(railIsOpen()).toBe(true)
    expect((await actionsTrigger()).textContent).toContain('2 pending')
  })

  it('reopens the rail for a pending proposal when the engineer returns to the incident', async () => {
    const rows = { current: [] as IntegrationOperation[] }
    const operations = operationsPort(rows)
    const emptyOperations = operationsPort({ current: [] })
    const host = (threadId: string, port: IntegrationOperationsPort) => (
      <Host operations={port} threadId={threadId} />
    )
    const { rerender } = render(host('incident-1', operations))
    const composer = screen.getByRole('textbox', { name: 'Message' })
    composer.focus()
    rows.current = [operation({ id: 'first' })]
    await tick(2600)
    expect(railIsOpen()).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'incidents.integrationRail.close' }))
    expect(railIsOpen()).toBe(false)

    rerender(host('incident-2', emptyOperations))
    await tick(2600)
    expect(railIsOpen()).toBe(false)

    rerender(host('incident-1', operations))
    await tick(2600)
    expect(railIsOpen()).toBe(true)
  })

  it('only raises the pending count when a proposal arrives while the Runbook rail is open', async () => {
    render(<Host operations={operationsPort({ current: [operation()] })} runbookOpenAtStart />)

    const trigger = await actionsTrigger()
    expect(trigger.textContent).toContain('1 pending')
    expect(railIsOpen()).toBe(false)
    expect(runbookButton().getAttribute('aria-pressed')).toBe('true')
  })

  it('keeps the selected operation and a review draft when switching between views', async () => {
    const rows = {
      current: [
        operation({ id: 'newer', createdAt: '2026-09-30T10:00:00.000Z' }),
        operation({ id: 'older', createdAt: '2026-09-30T09:00:00.000Z', actionId: 'apply_stimulus', ticketOperation: 'resolve', input: { class: 'UserRequest', id: 12, stimulus: 'ev_resolve' } }),
      ],
    }
    render(<Host resources={resourcesPort({ current: [document_({ selected: true })] })} operations={operationsPort(rows)} />)
    await waitFor(() => { expect(railIsOpen()).toBe(true) })
    const older = await screen.findByRole('button', { name: /incidents\.integrationWrites\.operation\.resolve/ })
    fireEvent.click(older)
    expect(screen.getByRole('region', { name: 'incidents.integrationWrites.operation.resolve' })).toBeTruthy()

    fireEvent.click(tab('sources'))
    expect(tab('sources').getAttribute('aria-selected')).toBe('true')
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    await user.click(await screen.findByRole('button', { name: /incidents\.knowledge\.picker\.placeholder/ }))
    await user.click(await screen.findByRole('option', { name: /Check uptime/ }))
    fireEvent.change(screen.getByLabelText('incidents.knowledge.parameters'), { target: { value: '{"host":"db-1"}' } })

    fireEvent.click(tab('ticketActions'))
    expect(tab('ticketActions').getAttribute('aria-selected')).toBe('true')
    expect(older.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('region', { name: 'incidents.integrationWrites.operation.resolve' })).toBeTruthy()

    fireEvent.click(tab('sources'))
    expect((screen.getByLabelText('incidents.knowledge.parameters') as HTMLTextAreaElement).value).toBe('{"host":"db-1"}')
  })

  it('closes on Escape and returns focus to the button that opened it', async () => {
    render(<Host resources={resourcesPort({ current: [ticket()] })} />)
    const trigger = await sourcesTrigger()

    trigger.focus()
    fireEvent.click(trigger)
    expect(railElement().contains(document.activeElement)).toBe(true)

    const active = document.activeElement
    if (!(active instanceof HTMLElement)) throw new Error('Rail did not receive focus')
    fireEvent.keyDown(active, { key: 'Escape' })

    expect(railIsOpen()).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('closes an open runbook list on the first Escape and the rail only on the second', async () => {
    render(<Host resources={resourcesPort({ current: [ticket({ selected: true })] })} />)
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    fireEvent.click(await sourcesTrigger())
    await user.click(await screen.findByRole('button', { name: /incidents\.knowledge\.picker\.placeholder/ }))
    expect(screen.getByRole('listbox')).toBeTruthy()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(railIsOpen()).toBe(true)

    await user.keyboard('{Escape}')
    expect(railIsOpen()).toBe(false)
  })

  it('shows sources and ticket actions read-only for an archived incident', async () => {
    render(<Host resources={resourcesPort({ current: [ticket()] })} operations={operationsPort({ current: [operation()] })} disabled />)
    await waitFor(() => { expect(railIsOpen()).toBe(true) })

    expect((screen.getByRole('button', { name: 'incidents.integrationWrites.approve' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'incidents.integrationWrites.cancel' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(tab('sources'))
    expect((screen.getByRole('button', { name: 'incidents.integrationResources.useAsSource' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('reports a refresh failure without hiding what it already showed', async () => {
    const port = resourcesPort({ current: [ticket()] })
    render(<Host resources={port} />)
    fireEvent.click(await sourcesTrigger())
    expect(screen.getByRole('article')).toBeTruthy()

    vi.mocked(port.list).mockRejectedValue(new Error('offline'))
    await tick(5200)

    expect(screen.getByRole('alert').textContent).toBe('incidents.integrationResources.error')
    expect(screen.getByRole('article')).toBeTruthy()
  })

  it('keeps the last ticket actions and reports a failure when an answer is not a list', async () => {
    const port = operationsPort({ current: [operation()] })
    const view = renderHook(() => usePolledActionRows('incident-not-a-list', port, 2500))
    await tick(0)
    expect(view.result.current.rows).toEqual([operation()])

    vi.mocked(port.list).mockImplementation(() => new Response('null').json())
    await tick(2500)

    expect(view.result.current.rows).toEqual([operation()])
    expect(view.result.current.failed).toBe(true)
  })
})

describe('webhook deliveries in the rail', () => {
  it('raises a count on its header entry point for a delivery that needs review without opening the rail', async () => {
    render(<Host deliveries={deliveriesPort({ current: [delivery(), delivery({ id: 'ok', eventId: 'evt-ok', state: 'succeeded' })] })} />)

    const trigger = await deliveriesTrigger()

    expect(trigger.textContent).toContain('1 to review')
    expect(railIsOpen()).toBe(false)
  })

  it('shows the deliveries and their recovery in the rail, and lets the engineer switch to them with the arrow keys', async () => {
    render(<Host resources={resourcesPort({ current: [ticket()] })} deliveries={deliveriesPort({ current: [delivery()] })} />)
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    fireEvent.click(await sourcesTrigger())

    tab('sources').focus()
    await user.keyboard('{ArrowRight}{ArrowRight}')

    expect(tab('deliveries').getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tab('deliveries'))
    expect(await screen.findByRole('button', { name: 'incidents.deliveries.retry' })).toBeTruthy()
    expect(within(railElement()).getByText('1 deliveries · 1 to review')).toBeTruthy()
  })

  it('has no deliveries view where the client has no deliveries', async () => {
    render(<Host resources={resourcesPort({ current: [ticket()] })} />)
    fireEvent.click(await sourcesTrigger())

    expect(screen.queryByRole('tab', { name: /incidents\.integrationRail\.deliveries/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /incidents\.integrationRail\.deliveries/ })).toBeNull()
  })

  it('does not let a slow older answer bring back a status that has already moved on', async () => {
    const answers: Array<(rows: IntegrationDelivery[]) => void> = []
    const port = deliveriesPort({ current: [] })
    vi.mocked(port.list).mockImplementation(() => new Promise<IntegrationDelivery[]>((resolve) => { answers.push(resolve) }))
    render(<Host deliveries={port} />)
    await tick(5200)
    expect(answers).toHaveLength(2)

    await act(async () => { answers[1]!([delivery({ state: 'succeeded' })]) })
    await act(async () => { answers[0]!([delivery({ state: 'failed' })]) })

    const trigger = await deliveriesTrigger()
    expect(trigger.textContent).not.toContain('to review')
    fireEvent.click(trigger)
    expect(screen.queryByRole('button', { name: 'incidents.deliveries.retry' })).toBeNull()
  })

  it('keeps polling while a list call hangs without showing an error', async () => {
    const port = resourcesPort({ current: [ticket()] })
    vi.mocked(port.list).mockImplementation(() => new Promise<IntegrationResource[]>(() => undefined))
    render(<QueryClientProvider client={new QueryClient()}><BitsentryServicesProvider services={services}>
      <IncidentIntegrationsRail threadId="incident-1" disabled={false} isOpen view="sources" onViewChange={() => undefined} onClose={() => undefined} resources={port} />
    </BitsentryServicesProvider></QueryClientProvider>)

    await tick(9900)

    expect(port.list).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows no error while an eight second first answer is pending', async () => {
    const port = resourcesPort({ current: [ticket()] })
    vi.mocked(port.list).mockImplementation(() => new Promise<IntegrationResource[]>((resolve) => { setTimeout(() => { resolve([ticket()]) }, 8000) }))
    render(<QueryClientProvider client={new QueryClient()}><BitsentryServicesProvider services={services}>
      <IncidentIntegrationsRail threadId="incident-1" disabled={false} isOpen view="sources" onViewChange={() => undefined} onClose={() => undefined} resources={port} />
    </BitsentryServicesProvider></QueryClientProvider>)

    await tick(6100)

    expect(screen.queryByRole('alert')).toBeNull()

    await tick(2000)

    expect(screen.getByRole('article', { name: ticket().title })).toBeTruthy()
  })

  it('notifies listeners once when two polls return structurally equal rows', async () => {
    vi.useFakeTimers()
    const port = resourcesPort({ current: [] })
    vi.mocked(port.list).mockImplementation(async () => [ticket()])
    let renders = 0
    const view = renderHook(() => {
      renders += 1
      return usePolledResourceRows('incident-equal-rows', port, 2500)
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(port.list).toHaveBeenCalledTimes(1)
    expect(view.result.current.rows).toHaveLength(1)
    const afterFirstNotification = renders

    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })

    expect(port.list).toHaveBeenCalledTimes(2)
    expect(renders).toBe(afterFirstNotification)
  })

  it('shows the list when every answer takes longer than the polling interval', async () => {
    const port = resourcesPort({ current: [ticket()] })
    vi.mocked(port.list).mockImplementation(() => new Promise<IntegrationResource[]>((resolve) => { setTimeout(() => { resolve([ticket()]) }, 8000) }))
    render(<Host resources={port} />)

    await tick(8100)

    fireEvent.click(await sourcesTrigger())
    expect(screen.getByRole('article', { name: ticket().title })).toBeTruthy()
  })

  it('never shows a late answer for the previous conversation', async () => {
    const answers: Array<(rows: IntegrationDelivery[]) => void> = []
    const first = deliveriesPort({ current: [] })
    vi.mocked(first.list).mockImplementation(() => new Promise<IntegrationDelivery[]>((resolve) => { answers.push(resolve) }))
    const view = render(deliveriesRail('incident-1', first))
    const next = deliveriesPort({ current: [] })
    vi.mocked(next.list).mockImplementation(() => new Promise<IntegrationDelivery[]>(() => undefined))
    view.rerender(deliveriesRail('incident-2', next))

    await act(async () => { answers[0]!([delivery()]) })

    expect(screen.queryByRole('button', { name: 'incidents.deliveries.retry' })).toBeNull()
  })

  it('shows nothing from the previous conversation while the next one loads', async () => {
    const view = render(deliveriesRail('incident-1', deliveriesPort({ current: [delivery()] })))
    expect(await screen.findByRole('button', { name: 'incidents.deliveries.retry' })).toBeTruthy()

    const next = deliveriesPort({ current: [] })
    vi.mocked(next.list).mockImplementation(() => new Promise<IntegrationDelivery[]>(() => undefined))
    view.rerender(deliveriesRail('incident-2', next))

    expect(screen.queryByRole('button', { name: 'incidents.deliveries.retry' })).toBeNull()
  })
})

describe('recovering a linked resource from the rail', () => {
  const recovery = (suffix: string) => `incidents.integrationRecovery.${suffix}`
  const refreshButton = () => screen.getByRole('button', { name: recovery('refresh') })
  function setup(refresh: NonNullable<IntegrationResourcesPort['refresh']>) {
    const rows = { current: [ticket()] }
    const port: IntegrationResourcesPort = { ...resourcesPort(rows), refresh }
    render(<Host resources={port} />)
    return { rows, port }
  }

  it('refreshes the card the engineer pressed and shows what the remote system reports now', async () => {
    const rows = { current: [ticket()] }
    const refresh = vi.fn(async () => { rows.current = [ticket({ state: { ref: 'R-000003', status: 'assigned', className: 'UserRequest' } })] })
    render(<Host resources={{ ...resourcesPort(rows), refresh }} />)
    fireEvent.click(await sourcesTrigger())
    expect(screen.getByText('resolved')).toBeTruthy()

    fireEvent.click(refreshButton())

    expect(await screen.findByText('assigned')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('warns that the remote resource was deleted and keeps the last known details on the card', async () => {
    const rows = { current: [ticket()] }
    const refresh = vi.fn(async () => { rows.current = [ticket({ state: { ref: 'R-000003', status: 'resolved', className: 'UserRequest', deleted: true } })] })
    render(<Host resources={{ ...resourcesPort(rows), refresh }} />)
    fireEvent.click(await sourcesTrigger())

    fireEvent.click(refreshButton())

    expect((await screen.findByRole('status')).textContent).toBe(recovery('deleted'))
    const card = screen.getByRole('article', { name: 'Logon Failure - Unknown user or bad password' })
    expect(within(card).getByText('R-000003 · UserRequest #3')).toBeTruthy()
    expect(within(card).getByText('resolved')).toBeTruthy()
  })

  it.each([
    ['a destination the host does not allow', new Error('Add the exact iTop baseUrl to ITOP_ALLOWED_BASE_URLS on the host'), 'destinationBlocked'],
    ['an unavailable plugin', new Error('Connection or plugin is unavailable.'), 'unavailable'],
    ['rejected credentials', new Error('Connection credentials were rejected.'), 'credentials'],
    ['a cancellation', Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }), 'cancelled'],
  ])('tells %s apart from a generic failure', async (_name, failure, key) => {
    setup(vi.fn(async () => { throw failure }))
    fireEvent.click(await sourcesTrigger())

    fireEvent.click(refreshButton())

    expect((await screen.findByRole('alert')).textContent).toBe(recovery(key))
  })

  it('keeps an unrecognised failure generic', async () => {
    setup(vi.fn(async () => { throw new Error('socket hang up') }))
    fireEvent.click(await sourcesTrigger())

    fireEvent.click(refreshButton())

    expect((await screen.findByRole('alert')).textContent).toBe('incidents.integrationWrites.error')
  })

  it('clears the message once the next attempt works and leaves the card in place throughout', async () => {
    const refresh = vi.fn().mockRejectedValueOnce(new Error('Connection credentials were rejected.')).mockResolvedValueOnce(undefined)
    setup(refresh)
    fireEvent.click(await sourcesTrigger())

    fireEvent.click(refreshButton())
    expect((await screen.findByRole('alert')).textContent).toBe(recovery('credentials'))
    expect(screen.getByRole('article')).toBeTruthy()

    fireEvent.click(refreshButton())
    await waitFor(() => { expect(screen.queryByRole('alert')).toBeNull() })
    expect(screen.getByRole('article')).toBeTruthy()
  })

  it('shows no refresh where the client cannot refresh', async () => {
    render(<Host resources={resourcesPort({ current: [ticket()] })} />)
    fireEvent.click(await sourcesTrigger())

    expect(screen.queryByRole('button', { name: recovery('refresh') })).toBeNull()
  })
})

const staleMessage = 'Connection changed. Create a new preview.'

function memoryStore(): IntegrationOperationStore {
  const rows = new Map<string, IntegrationOperation>()
  return {
    list: async (threadId) => [...rows.values()].filter((row) => row.threadId === threadId),
    get: async (id) => rows.get(id) ?? null,
    create: async (row) => { rows.set(row.id, row) },
    transition: async (id, expected, patch) => {
      const row = rows.get(id)
      if (row === undefined || row.status !== expected) return false
      rows.set(id, { ...row, ...patch })
      return true
    },
  }
}

describe('a refused approval in the rail', () => {
  it('stays visible across list refreshes while the operation waits, unchanged, for a new preview', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true, status: 200, data: {} })
    const runtime: IntegrationWriteRuntime = {
      connection: { id: connectionId, name: 'Team wiki', pluginId: 'outline', target: 'https://outline.example/api', enabled: true, authMode: 'token', availability: 'configured', actions: [], revision: 'saved-once' },
      plugin: { id: 'outline', name: 'Outline', version: '1.0.0', description: 'Documents', type: 'data_source', auth: { fields: [] }, actions: [{ id: 'create_document', title: 'Create', description: 'Create', riskLevel: 'write', fields: [{ key: 'title', label: 'Title', type: 'string', required: true }] }] },
      execute,
      read: vi.fn(),
    }
    const service = new IntegrationOperationService(memoryStore(), async () => runtime)
    const proposal = await service.propose('incident-1', { connectionId, actionId: 'create_document', input: { title: 'Exact approved title' } })
    const port: IntegrationOperationsPort = {
      list: (threadId) => service.list(threadId),
      approve: async (threadId, id, closeRequested) => { await service.approve(threadId, id, closeRequested); },
      cancel: async (threadId, id) => { await service.cancel(threadId, id); },
    }
    render(<Host operations={port} />)
    await waitFor(() => { expect(railIsOpen()).toBe(true) })

    runtime.connection.revision = 'saved-again'
    fireEvent.click(screen.getByRole('button', { name: 'incidents.integrationWrites.approve' }))
    expect((await screen.findByRole('alert')).textContent).toBe(staleMessage)

    await tick(5200)

    expect(screen.getByRole('alert').textContent).toBe(staleMessage)
    expect(screen.queryByText('incidents.integrationWrites.error')).toBeNull()
    expect((screen.getByRole('button', { name: 'incidents.integrationWrites.approve' }) as HTMLButtonElement).disabled).toBe(false)
    expect(execute).not.toHaveBeenCalled()
    expect((await service.list('incident-1')).find((row) => row.id === proposal.id)?.status).toBe('proposed')
  })
})
