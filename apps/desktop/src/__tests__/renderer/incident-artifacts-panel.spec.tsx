// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { webcrypto } from 'node:crypto'
import {
  IntegrationOperationService,
  type IntegrationOperation,
  type IntegrationOperationStore,
  type IntegrationResource,
  type IntegrationWriteRuntime,
} from '@bitsentry-ce/core/features/plugins'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spyOnEnglishTranslation } from '../helpers/spyOnEnglishTranslation'

spyOnEnglishTranslation('common', 'incidents')

import IncidentArtifactsDrawer from '@bitsentry-ce/components/investigation/IncidentArtifactsDrawer'
import { useIncidentArtifactsData } from '@bitsentry-ce/components/investigation/IncidentArtifactsPanel'
import { useArtifactsPanelState } from '@bitsentry-ce/components/investigation/artifacts-panel-state'
import type { IncidentArtifactsMessage } from '@bitsentry-ce/components/investigation/IncidentArtifactsRail'
import type { IntegrationOperationsPort } from '@bitsentry-ce/components/investigation/IntegrationActionsView'
import type { IntegrationResourcesPort } from '@bitsentry-ce/components/investigation/IntegrationSourcesView'
import { BitsentryServicesProvider } from '@bitsentry-ce/components/services/context'
import { createAgentServicePort } from '../helpers/createAgentServicePort'
import { createRunbookServices } from '../helpers/createRunbookServices'
import { installRunbookExecutionEvents } from '@bitsentry-ce/components/runbook/executionEvents'

const INCIDENT = 'incident-1'
const connectionId = '11111111-1111-4111-8111-111111111111'
const NO_MESSAGES: IncidentArtifactsMessage[] = []
const services = { runbooks: createRunbookServices({ list: async () => [] }), agent: createAgentServicePort() }

function ticket(overrides: Partial<IntegrationResource> = {}): IntegrationResource {
  return {
    threadId: INCIDENT, connectionId, connectionName: 'Itop Bitsentry', resourceType: 'ticket', externalId: '3',
    url: 'https://itop.example/pages/UI.php?operation=details&class=UserRequest&id=3', title: 'Logon Failure - Unknown user or bad password',
    state: { ref: 'R-000003', status: 'resolved', className: 'UserRequest' }, observedAt: '2026-10-05T09:00:00.000Z', ...overrides,
  }
}
function operation(overrides: Partial<IntegrationOperation> = {}): IntegrationOperation {
  return {
    id: '22222222-2222-4222-8222-222222222222', threadId: INCIDENT, connectionId, connectionName: 'Itop Bitsentry',
    target: 'https://itop.example/webservices/rest.php', pluginId: 'itop', actionId: 'create_object',
    input: { class: 'UserRequest', fields: { title: 'Disposable Sandbox ticket' }, outputFields: 'ref' },
    publicUpdate: false, requiresCloseRequest: false, pluginVersion: '1.0.0', connectionRevision: 'saved-once', ticketOperation: 'create',
    status: 'proposed', createdAt: '2026-10-05T09:00:00.000Z', updatedAt: '2026-10-05T09:00:00.000Z', ...overrides,
  }
}
interface PanelProps { resources?: IntegrationResourcesPort; operations: IntegrationOperationsPort; disabled?: boolean }

/** The Incident host: the Artifacts drawer opens by itself for a request that waits for the engineer. */
function Panel({ disabled = false, ...ports }: PanelProps) {
  const data = useIncidentArtifactsData({ threadId: INCIDENT, messages: NO_MESSAGES, ...ports })
  const state = useArtifactsPanelState({ incidentId: INCIDENT, summary: data.summary })
  return (
    <IncidentArtifactsDrawer
      threadId={INCIDENT} disabled={disabled} isOpen={state.open} filter={state.filter}
      onFilterChange={state.setFilter} onClose={state.close} data={data}
    />
  )
}

const queryClient = new QueryClient()
let stopExecutionEvents: () => void

function Host(props: PanelProps) {
  return <QueryClientProvider client={queryClient}><BitsentryServicesProvider services={services}><Panel {...props} /></BitsentryServicesProvider></QueryClientProvider>
}

const panelIsOpen = () => document.querySelector('aside')?.getAttribute('aria-hidden') === 'false'
const needsYou = () => screen.getByRole('region', { name: 'Needs you' })
const noNeedsYou = () => screen.queryByRole('region', { name: 'Needs you' })

beforeEach(() => {
  stopExecutionEvents = installRunbookExecutionEvents(services.runbooks, queryClient)
  Element.prototype.scrollIntoView = () => undefined
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
  localStorage.clear()
})
afterEach(() => {
  cleanup()
  stopExecutionEvents()
  queryClient.clear()
})

describe('ticket actions in the panel', () => {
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
  async function proposeDocument() {
    const runtime: IntegrationWriteRuntime = {
      connection: { id: connectionId, name: 'Team wiki', pluginId: 'outline', target: 'https://outline.example/api', enabled: true, authMode: 'token', availability: 'configured', actions: [], revision: 'saved-once' },
      plugin: { id: 'outline', name: 'Outline', version: '1.0.0', description: 'Documents', type: 'data_source', auth: { fields: [] }, actions: [{ id: 'create_document', title: 'Create', description: 'Create', riskLevel: 'write', fields: [{ key: 'title', label: 'Title', type: 'string', required: true }] }] },
      execute: async () => ({ pluginId: 'outline', actionId: 'create_document', ok: true, status: 200, summary: 'Created', data: { id: 'doc-9' } }),
      read: vi.fn(),
    }
    const service = new IntegrationOperationService(memoryStore(), async () => runtime)
    const proposal = await service.propose(INCIDENT, { connectionId, actionId: 'create_document', input: { title: 'Exact approved title' } })
    const port: IntegrationOperationsPort = {
      list: (threadId) => service.list(threadId),
      approve: async (threadId, id, closeRequested) => { await service.approve(threadId, id, closeRequested); },
      cancel: async (threadId, id) => { await service.cancel(threadId, id); },
    }
    return { service, proposal, port }
  }

  it('applies exactly the proposed change when it is approved from "Needs you", and the item leaves "Needs you"', async () => {
    const { service, proposal, port } = await proposeDocument()
    render(<Host operations={port} />)
    await waitFor(() => { expect(panelIsOpen()).toBe(true) })
    const card = within(needsYou()).getByRole('article', { name: 'create_document' })
    expect(within(card).getAllByText('Exact approved title').length).toBeGreaterThan(0)

    fireEvent.click(within(card).getByRole('button', { name: 'Approve this exact change' }))

    await waitFor(() => { expect(noNeedsYou()).toBeNull() })
    const settled = (await service.list(INCIDENT)).find((row) => row.id === proposal.id)
    expect(settled?.status).toBe('succeeded')
    expect(settled?.result).toMatchObject({ id: 'doc-9' })
    expect(within(screen.getByRole('article', { name: 'create_document' })).getByText('Succeeded')).toBeTruthy()
  })

  it('shows tickets and approvals read-only for an archived incident', async () => {
    render(<Host resources={{ list: async () => [ticket()], select: async () => undefined }} operations={{ list: async () => [operation()], approve: async () => undefined, cancel: async () => undefined }} disabled />)
    await waitFor(() => { expect(panelIsOpen()).toBe(true) })

    expect((screen.getByRole('button', { name: 'Approve this exact change' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Reject' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Use as source' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
