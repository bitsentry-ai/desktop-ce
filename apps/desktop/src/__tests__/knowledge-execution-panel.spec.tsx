// @vitest-environment jsdom

import { webcrypto } from 'node:crypto'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { IntegrationResource } from '@bitsentry-ce/core/features/plugins'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spyOnIncidentTranslation } from './helpers/spyOnIncidentTranslation'

spyOnIncidentTranslation()

import { KnowledgeExecutionPanel } from '@bitsentry-ce/components/investigation/KnowledgeExecutionPanel'
import IncidentIntegrationsRail from '@bitsentry-ce/components/investigation/IncidentIntegrationsRail'
import { BitsentryServicesProvider } from '@bitsentry-ce/components/services/context'
import type { BitsentryServicePorts, RunbookRecord, RunbookExecutionRecord } from '@bitsentry-ce/components/services/contracts'
import { createRunbookServices } from './helpers/createRunbookServices'

const label = (suffix: string) => `incidents.knowledge.${suffix}`

function execution(executionId: string, output: string): RunbookExecutionRecord {
  return {
    executionId, runbookId: 'rb-1', runbookTitle: 'Check uptime', status: 'running', startedAt: '2026-09-30T09:10:00.000Z', source: 'manual',
    steps: [{ actionId: 'a1', order: 1, type: 'shell', title: 'Uptime', status: 'completed', output }],
  }
}

function runbook(revisionNumber: number, command = 'uptime'): RunbookRecord {
  return {
    id: 'rb-1', title: 'Check uptime', description: '', revisionNumber,
    createdAt: '2026-09-30T00:00:00.000Z', updatedAt: '2026-09-30T00:00:00.000Z',
    actions: [{ id: 'a1', type: 'shell', title: 'Uptime', command }],
  } satisfies RunbookRecord
}

interface StartedRun { runbookId: string; revision: number | undefined; parameters: Record<string, string> | undefined }

/** The server: a repeated request key belongs to the run it already started. */
function setup() {
  const world = {
    catalog: [runbook(1)],
    losesAnswer: false,
    started: new Map<string, StartedRun>(),
    executions: new Map<string, Promise<RunbookExecutionRecord>>(),
  }
  const runbooks = createRunbookServices({
    list: async () => world.catalog,
    getExecution: async (id: string) => world.executions.get(id) ?? execution(id, 'up 3 days'),
    execute: async (request) => {
      const key = request.requestKey ?? ''
      if (!world.started.has(key)) world.started.set(key, { runbookId: request.runbookId, revision: request.expectedRevisionNumber, parameters: request.parameterValues })
      if (world.losesAnswer) throw new Error('unconfirmed')
      return { executionId: `exec-${String([...world.started.keys()].indexOf(key) + 1)}`, resultId: 'result' }
    },
  })
  return { world, services: { runbooks }, started: () => [...world.started.values()] }
}

function renderPanel(services: BitsentryServicePorts) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BitsentryServicesProvider services={services}>
        <KnowledgeExecutionPanel threadId="thread-1" disabled={false} />
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  )
}

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

async function review() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  await choose(user)
  fireEvent.click(approveBox())
}
const pickerTrigger = () => screen.findByRole('button', { name: new RegExp(`${label('picker.placeholder')}|Check uptime`) })
const choose = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await pickerTrigger())
  await user.click(await screen.findByRole('option', { name: /Check uptime/ }))
}
const run = () => fireEvent.click(screen.getByRole('button', { name: label('execute') }))
const approveBox = () => screen.getByLabelText(label('approveExecution')) as HTMLInputElement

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

describe('KnowledgeExecutionPanel', () => {
  it('never runs before the engineer explicitly approves the reviewed steps', async () => {
    const { services, started } = setup()
    renderPanel(services)
    await choose(userEvent.setup({ advanceTimers: vi.advanceTimersByTime }))

    expect(approveBox().checked).toBe(false)
    run()
    await tick(200)
    expect(started()).toEqual([])

    fireEvent.click(approveBox())
    run()
    await waitFor(() => { expect(started()).toEqual([{ runbookId: 'rb-1', revision: 1, parameters: {} }]) })
  })

  it('drops the approval and shows the new steps when the runbook changes after review', async () => {
    const { world, services, started } = setup()
    renderPanel(services)
    await review()
    expect(approveBox().checked).toBe(true)

    world.catalog = [runbook(2, 'rm -rf /tmp/scratch')]
    await tick(5200)

    expect(approveBox().checked).toBe(false)
    expect(screen.getByText(/rm -rf \/tmp\/scratch/)).toBeTruthy()
    run()
    await tick(200)
    expect(started()).toEqual([])

    fireEvent.click(approveBox())
    run()
    await waitFor(() => { expect(started()).toEqual([{ runbookId: 'rb-1', revision: 2, parameters: {} }]) })
  })

  it('clears the selection and approval when the reviewed runbook is removed', async () => {
    const { world, services } = setup()
    renderPanel(services)
    await review()

    world.catalog = []
    await tick(5200)

    expect(screen.queryByLabelText(label('approveExecution'))).toBeNull()
    expect((await pickerTrigger()).textContent).toContain(label('picker.placeholder'))
  })

  it('starts a new run for each approved run, even with identical steps and parameters', async () => {
    const { services, started } = setup()
    renderPanel(services)
    await review()
    run()
    await screen.findByText(/up 3 days/)

    fireEvent.click(approveBox())
    run()

    const same = { runbookId: 'rb-1', revision: 1, parameters: {} }
    await waitFor(() => { expect(started()).toEqual([same, same]) })
  })

  it('does not start a second run when a run without a confirmed answer is retried, but does for changed parameters', async () => {
    const { world, services, started } = setup()
    renderPanel(services)
    await review()
    world.losesAnswer = true
    run()
    await screen.findByText(label('executeError'))

    world.losesAnswer = false
    run()
    await screen.findByText(/up 3 days/)
    expect(started()).toEqual([{ runbookId: 'rb-1', revision: 1, parameters: {} }])

    fireEvent.change(screen.getByLabelText(label('parameters')), { target: { value: '{"host":"sandbox"}' } })
    fireEvent.click(approveBox())
    run()
    await waitFor(() => {
      expect(started()).toEqual([
        { runbookId: 'rb-1', revision: 1, parameters: {} },
        { runbookId: 'rb-1', revision: 1, parameters: { host: 'sandbox' } },
      ])
    })
  })

  it('does not show the previous run while the next run is loading', async () => {
    const { world, services } = setup()
    renderPanel(services)
    await review()
    run()
    await screen.findByText(/up 3 days/)

    let finish!: (value: RunbookExecutionRecord) => void
    world.executions.set('exec-2', new Promise((resolve) => { finish = resolve }))
    fireEvent.click(approveBox())
    run()

    await waitFor(() => { expect(screen.queryByText(/up 3 days/)).toBeNull() })
    await act(async () => { finish(execution('exec-2', 'up 4 days')) })
    expect(await screen.findByText(/up 4 days/)).toBeTruthy()
  })
})

describe('the integrations rail sources view', () => {
  const resource = (selected: boolean): IntegrationResource => ({
    threadId: 'thread-1', connectionId: '11111111-1111-4111-8111-111111111111', connectionName: 'Wiki', resourceType: 'document',
    externalId: 'doc-1', url: 'https://outline.example/doc/1', title: 'Failover guide', state: {}, observedAt: '2026-09-30T00:00:00.000Z', selected,
  })

  it('does not lose a running execution when the last selected source is unchecked', async () => {
    const { services } = setup()
    const rows = { current: [resource(true)] }
    const resources = { list: async () => rows.current, select: async () => undefined }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BitsentryServicesProvider services={services}>
          <IncidentIntegrationsRail isOpen view="sources" onViewChange={() => undefined} onClose={() => undefined} threadId="thread-1" disabled={false} resources={resources} />
        </BitsentryServicesProvider>
      </QueryClientProvider>,
    )
    await review()
    run()
    await screen.findByText(/up 3 days/)

    rows.current = [resource(false)]
    await tick(5200)

    expect(screen.getByText(/up 3 days/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: new RegExp(`${label('picker.placeholder')}|Check uptime`) })).toBeNull()
  })
})
