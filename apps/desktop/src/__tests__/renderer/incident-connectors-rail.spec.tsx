// @vitest-environment jsdom

import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { webcrypto } from 'node:crypto'
import {
  ConnectorOperationService,
  type ConnectorOperation,
  type ConnectorOperationStore,
  type ConnectorResource,
  type ConnectorWriteRuntime,
} from '@bitsentry-ce/core/features/connectors'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spyOnIncidentTranslation } from '../helpers/spyOnIncidentTranslation'

spyOnIncidentTranslation()

import IncidentConnectorsRail, {
  ConnectorsRailTriggers,
  useConnectorsRailState,
  usePolledActionRows,
} from '@bitsentry-ce/components/investigation/IncidentConnectorsRail'
import type { ConnectorOperationsPort } from '@bitsentry-ce/components/investigation/ConnectorActionsView'
import type { ConnectorDelivery, ConnectorDeliveriesPort } from '@bitsentry-ce/components/investigation/ConnectorDeliveriesView'
import type { ConnectorResourcesPort } from '@bitsentry-ce/components/investigation/ConnectorSourcesView'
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

function ticket(overrides: Partial<ConnectorResource> = {}): ConnectorResource {
  return {
    threadId: 'incident-1', connectionId, connectionName: 'Itop Bitsentry', resourceType: 'ticket', externalId: '3',
    url: 'https://itop.example/pages/UI.php?operation=details&class=UserRequest&id=3', title: 'Logon Failure - Unknown user or bad password',
    state: { ref: 'R-000003', status: 'resolved', className: 'UserRequest' }, observedAt: '2026-09-30T09:00:00.000Z', ...overrides,
  }
}
function document_(overrides: Partial<ConnectorResource> = {}): ConnectorResource {
  return {
    threadId: 'incident-1', connectionId, connectionName: 'Team wiki', resourceType: 'document', externalId: 'doc-1',
    url: 'https://outline.example/doc/1', title: 'Sandbox connector read example', state: {}, observedAt: '2026-09-30T08:00:00.000Z', ...overrides,
  }
}
function operation(overrides: Partial<ConnectorOperation> = {}): ConnectorOperation {
  return {
    id: '22222222-2222-4222-8222-222222222222', threadId: 'incident-1', connectionId, connectionName: 'Itop Bitsentry',
    target: 'https://itop.example/webservices/rest.php', connectorId: 'itop', actionId: 'create_object',
    input: { class: 'UserRequest', fields: { title: 'Disposable Sandbox ticket' }, outputFields: 'ref' },
    publicUpdate: false, requiresCloseRequest: false, connectorVersion: '1.0.0', connectionRevision: 'saved-once', ticketOperation: 'create',
    status: 'proposed', createdAt: '2026-09-30T09:00:00.000Z', updatedAt: '2026-09-30T09:00:00.000Z', ...overrides,
  }
}
/** The rail of one conversation, open on its deliveries. */
const deliveriesRail = (threadId: string, deliveries: ConnectorDeliveriesPort) => (
  <QueryClientProvider client={new QueryClient()}>
    <BitsentryServicesProvider services={services}>
      <IncidentConnectorsRail threadId={threadId} disabled={false} isOpen view="deliveries" onViewChange={() => undefined} onClose={() => undefined} deliveries={deliveries} />
    </BitsentryServicesProvider>
  </QueryClientProvider>
)
const resourcesPort = (rows: { current: ConnectorResource[] }): ConnectorResourcesPort => ({ list: vi.fn(async () => rows.current), select: vi.fn(async () => undefined) })
const delivery = (overrides: Partial<ConnectorDelivery> = {}): ConnectorDelivery => ({
  id: '33333333-3333-4333-8333-333333333333', eventId: 'evt-change-0001', channel: 'itop:changes', state: 'failed', externalId: null, updatedAt: '2026-09-30T09:30:00.000Z', ...overrides,
})
const deliveriesPort = (rows: { current: ConnectorDelivery[] }): ConnectorDeliveriesPort => ({ list: vi.fn(async () => rows.current), retry: vi.fn(async () => undefined), reconcile: vi.fn(async () => undefined) })
const operationsPort = (rows: { current: ConnectorOperation[] }): ConnectorOperationsPort => ({ list: vi.fn(async () => rows.current), approve: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) })

const closeRunbookRail = () => undefined

/** An Incident host: the header entry points and the rail. */
function RailHost({ resources, operations, deliveries, threadId = 'incident-1', disabled = false }: {
  resources?: ConnectorResourcesPort; operations?: ConnectorOperationsPort; deliveries?: ConnectorDeliveriesPort; threadId?: string; disabled?: boolean
}) {
  const rail = useConnectorsRailState({ incidentId: threadId, runbookRailOpen: false, closeRunbookRail, resources, operations, deliveries })
  return (
      <BitsentryServicesProvider services={services}>
      <ConnectorsRailTriggers state={rail} />
      <IncidentConnectorsRail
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
const deliveriesTrigger = () => screen.findByRole('button', { name: /incidents\.connectorRail\.deliveries/ })
const tab = (name: 'sources' | 'ticketActions' | 'deliveries') => screen.getByRole('tab', { name: new RegExp(`incidents\\.connectorRail\\.${name}`) })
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

describe('the connectors rail beside the Incident chat', () => {
  it('keeps the selected operation and a review draft when switching between views', async () => {
    const rows = {
      current: [
        operation({ id: 'newer', createdAt: '2026-09-30T10:00:00.000Z' }),
        operation({ id: 'older', createdAt: '2026-09-30T09:00:00.000Z', actionId: 'apply_stimulus', ticketOperation: 'resolve', input: { class: 'UserRequest', id: 12, stimulus: 'ev_resolve' } }),
      ],
    }
    render(<Host resources={resourcesPort({ current: [document_({ selected: true })] })} operations={operationsPort(rows)} />)
    await waitFor(() => { expect(railIsOpen()).toBe(true) })
    const older = await screen.findByRole('button', { name: /incidents\.connectorWrites\.operation\.resolve/ })
    fireEvent.click(older)
    expect(screen.getByRole('region', { name: 'incidents.connectorWrites.operation.resolve' })).toBeTruthy()

    fireEvent.click(tab('sources'))
    expect(tab('sources').getAttribute('aria-selected')).toBe('true')
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    await user.click(await screen.findByRole('button', { name: /incidents\.knowledge\.picker\.placeholder/ }))
    await user.click(await screen.findByRole('option', { name: /Check uptime/ }))
    fireEvent.change(screen.getByLabelText('incidents.knowledge.parameters'), { target: { value: '{"host":"db-1"}' } })

    fireEvent.click(tab('ticketActions'))
    expect(tab('ticketActions').getAttribute('aria-selected')).toBe('true')
    expect(older.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('region', { name: 'incidents.connectorWrites.operation.resolve' })).toBeTruthy()

    fireEvent.click(tab('sources'))
    expect((screen.getByLabelText('incidents.knowledge.parameters') as HTMLTextAreaElement).value).toBe('{"host":"db-1"}')
  })

  it('shows sources and ticket actions read-only for an archived incident', async () => {
    render(<Host resources={resourcesPort({ current: [ticket()] })} operations={operationsPort({ current: [operation()] })} disabled />)
    await waitFor(() => { expect(railIsOpen()).toBe(true) })

    expect((screen.getByRole('button', { name: 'incidents.connectorWrites.approve' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'incidents.connectorWrites.cancel' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(tab('sources'))
    expect((screen.getByRole('button', { name: 'incidents.connectorResources.useAsSource' }) as HTMLButtonElement).disabled).toBe(true)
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
  it('does not let a slow older answer bring back a status that has already moved on', async () => {
    const answers: Array<(rows: ConnectorDelivery[]) => void> = []
    const port = deliveriesPort({ current: [] })
    vi.mocked(port.list).mockImplementation(() => new Promise<ConnectorDelivery[]>((resolve) => { answers.push(resolve) }))
    render(<Host deliveries={port} />)
    await tick(5200)

    await act(async () => { answers[1]!([delivery({ state: 'succeeded' })]) })
    await act(async () => { answers[0]!([delivery({ state: 'failed' })]) })

    const trigger = await deliveriesTrigger()
    expect(trigger.textContent).not.toContain('to review')
    fireEvent.click(trigger)
    expect(screen.queryByRole('button', { name: 'incidents.deliveries.retry' })).toBeNull()
  })

  it('never shows a late answer for the previous conversation', async () => {
    const answers: Array<(rows: ConnectorDelivery[]) => void> = []
    const first = deliveriesPort({ current: [] })
    vi.mocked(first.list).mockImplementation(() => new Promise<ConnectorDelivery[]>((resolve) => { answers.push(resolve) }))
    const view = render(deliveriesRail('incident-1', first))
    const next = deliveriesPort({ current: [] })
    vi.mocked(next.list).mockImplementation(() => new Promise<ConnectorDelivery[]>(() => undefined))
    view.rerender(deliveriesRail('incident-2', next))

    await act(async () => { answers[0]!([delivery()]) })

    expect(screen.queryByRole('button', { name: 'incidents.deliveries.retry' })).toBeNull()
  })

  it('shows nothing from the previous conversation while the next one loads', async () => {
    const view = render(deliveriesRail('incident-1', deliveriesPort({ current: [delivery()] })))
    expect(await screen.findByRole('button', { name: 'incidents.deliveries.retry' })).toBeTruthy()

    const next = deliveriesPort({ current: [] })
    vi.mocked(next.list).mockImplementation(() => new Promise<ConnectorDelivery[]>(() => undefined))
    view.rerender(deliveriesRail('incident-2', next))

    expect(screen.queryByRole('button', { name: 'incidents.deliveries.retry' })).toBeNull()
  })
})

const staleMessage = 'Connection changed. Create a new preview.'

function memoryStore(): ConnectorOperationStore {
  const rows = new Map<string, ConnectorOperation>()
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
    const sent: unknown[] = []
    const runtime: ConnectorWriteRuntime = {
      connection: { id: connectionId, name: 'Team wiki', connectorId: 'outline', target: 'https://outline.example/api', enabled: true, authMode: 'token', availability: 'configured', actions: [], revision: 'saved-once' },
      connector: { id: 'outline', name: 'Outline', version: '1.0.0', description: 'Documents', type: 'data_source', auth: { fields: [] }, actions: [{ id: 'create_document', title: 'Create', description: 'Create', riskLevel: 'write', fields: [{ key: 'title', label: 'Title', type: 'string', required: true }] }] },
      execute: async (request) => {
        sent.push(request)
        return { connectorId: 'outline', actionId: 'create_document', ok: true, status: 200, summary: 'Created', data: {} }
      },
      read: vi.fn(),
    }
    const service = new ConnectorOperationService(memoryStore(), async () => runtime)
    const proposal = await service.propose('incident-1', { connectionId, actionId: 'create_document', input: { title: 'Exact approved title' } })
    const port: ConnectorOperationsPort = {
      list: (threadId) => service.list(threadId),
      approve: async (threadId, id, closeRequested) => { await service.approve(threadId, id, closeRequested); },
      cancel: async (threadId, id) => { await service.cancel(threadId, id); },
    }
    render(<Host operations={port} />)
    await waitFor(() => { expect(railIsOpen()).toBe(true) })

    runtime.connection.revision = 'saved-again'
    fireEvent.click(screen.getByRole('button', { name: 'incidents.connectorWrites.approve' }))
    expect((await screen.findByRole('alert')).textContent).toBe(staleMessage)

    await tick(5200)

    expect(screen.getByRole('alert').textContent).toBe(staleMessage)
    expect(screen.queryByText('incidents.connectorWrites.error')).toBeNull()
    expect((screen.getByRole('button', { name: 'incidents.connectorWrites.approve' }) as HTMLButtonElement).disabled).toBe(false)
    expect(sent).toEqual([])
    expect((await service.list('incident-1')).find((row) => row.id === proposal.id)?.status).toBe('proposed')
  })
})
