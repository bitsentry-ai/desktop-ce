// @vitest-environment jsdom

import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { IntegrationOperationWithPolicy as IntegrationOperation } from '@bitsentry-ce/components/services/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { markHiddenCharacters } from '@bitsentry-ce/components/lib/mark-hidden-characters'
import { spyOnTranslation } from './helpers/spyOnTranslation'

spyOnTranslation((key) => key)

import {
  IntegrationActionsView,
  summarizeOperation,
  type IntegrationOperationsPort,
} from '@bitsentry-ce/components/investigation/IntegrationActionsView'

afterEach(cleanup)

const label = (suffix: string) => `incidents.integrationWrites.${suffix}`

function operation(overrides: Partial<IntegrationOperation> = {}): IntegrationOperation {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    threadId: 'thread-1',
    connectionId: '11111111-1111-4111-8111-111111111111',
    connectionName: 'Itop Bitsentry',
    target: 'https://itop.example/webservices/rest.php',
    pluginId: 'itop',
    actionId: 'create_object',
    input: {
      class: 'UserRequest',
      fields: { title: 'QA 565 disposable', description: 'Line one\nLine two', org_id: 'SELECT Organization WHERE id = 2' },
      outputFields: 'ref',
    },
    publicUpdate: false,
    requiresCloseRequest: false,
    pluginVersion: '1.0.0',
    connectionRevision: 'saved-once',
    ticketOperation: 'create',
    status: 'proposed',
    createdAt: '2026-09-29T00:00:00.000Z',
    updatedAt: '2026-09-29T00:00:00.000Z',
    ...overrides,
  }
}
const resolveRequest = (overrides: Partial<IntegrationOperation> = {}) =>
  operation({ id: '33333333-3333-4333-8333-333333333333', actionId: 'apply_stimulus', ticketOperation: 'resolve', input: { class: 'UserRequest', id: 12, stimulus: 'ev_resolve' }, ...overrides })

interface Approval { id: string; closeRequested: boolean; reference: string | undefined }

/** The main process: it keeps the requests and what each approval said, and refuses with `refuse` when it is set. */
function fakeServer(initial: IntegrationOperation[], options: { refuse?: string; currentUserId?: number } = {}) {
  let rows = initial
  const approvals: Approval[] = []
  const requested: string[] = []
  const settle = (id: string, status: IntegrationOperation['status']) => { rows = rows.map((row) => row.id === id ? { ...row, status } : row) }
  const port: IntegrationOperationsPort = {
    currentUserId: options.currentUserId,
    list: async () => rows,
    approve: async (_threadId, id, closeRequested, reference) => {
      requested.push(id)
      if (options.refuse !== undefined) throw new Error(options.refuse)
      approvals.push({ id, closeRequested, reference })
      settle(id, 'succeeded')
    },
    cancel: async (_threadId, id) => { settle(id, 'cancelled') },
  }
  return { port, approvals, requested, statuses: () => Object.fromEntries(rows.map((row) => [row.id, row.status])) }
}

/** Holds the rows the way the rail does: a decision refreshes them from the port. */
function Harness({ port, initial, disabled }: { port: IntegrationOperationsPort; initial: IntegrationOperation[]; disabled: boolean }) {
  const [rows, setRows] = useState(initial)
  return <IntegrationActionsView threadId="thread-1" rows={rows} failed={false} disabled={disabled} service={port} onRefresh={async () => { setRows(await port.list('thread-1')) }} />
}
function renderView(rows: IntegrationOperation[], options: { disabled?: boolean; refuse?: string; currentUserId?: number } = {}) {
  const server = fakeServer(rows, options)
  render(<Harness port={server.port} initial={rows} disabled={options.disabled ?? false} />)
  return server
}
const proposal = (operationKey: string) => screen.getByRole('region', { name: label(`operation.${operationKey}`) })
const approveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: label('approve') })
const cancelButton = () => screen.getByRole<HTMLButtonElement>('button', { name: label('cancel') })

describe('the ticket actions view', () => {
  it('shows the target and every changed value of the request awaiting approval', () => {
    renderView([resolveRequest({ status: 'succeeded', createdAt: '2026-09-30T00:00:00.000Z' }), operation()])

    const region = proposal('create')
    for (const value of ['https://itop.example/webservices/rest.php', 'create_object', 'UserRequest', 'QA 565 disposable', 'SELECT Organization WHERE id = 2']) {
      expect(within(region).getAllByText(value).length).toBeGreaterThan(0)
    }
    expect(within(region).getAllByText(/Line one\s+Line two/).length).toBeGreaterThan(0)
  })

  it('approves only the selected request and withdraws the decision once it is done', async () => {
    const row = operation()
    const other = resolveRequest({ createdAt: '2026-09-28T00:00:00.000Z' })
    const server = renderView([row, other])

    fireEvent.click(approveButton())

    await waitFor(() => { expect(screen.queryByRole('button', { name: label('approve') })).toBeNull() })
    expect(server.statuses()).toEqual({ [row.id]: 'succeeded', [other.id]: 'proposed' })
    expect(server.approvals).toEqual([{ id: row.id, closeRequested: false, reference: undefined }])
  })

  it('rejects only the selected request, without approving anything', async () => {
    const row = operation()
    const other = resolveRequest({ createdAt: '2026-09-28T00:00:00.000Z' })
    const server = renderView([row, other])

    fireEvent.click(cancelButton())

    await waitFor(() => { expect(server.statuses()).toEqual({ [row.id]: 'cancelled', [other.id]: 'proposed' }) })
    expect(server.approvals).toEqual([])
  })

  it('keeps a close approval disabled until the engineer explicitly asks for it', async () => {
    const row = operation({ actionId: 'apply_stimulus', ticketOperation: 'close', requiresCloseRequest: true, input: { class: 'UserRequest', id: 12, stimulus: 'ev_close' } })
    const server = renderView([row])

    expect(approveButton().disabled).toBe(true)

    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(approveButton())
    await waitFor(() => { expect(server.approvals).toEqual([{ id: row.id, closeRequested: true, reference: undefined }]) })
  })

  it('disables both decisions in an archived conversation', () => {
    renderView([operation()], { disabled: true })

    expect(approveButton().disabled).toBe(true)
    expect(cancelButton().disabled).toBe(true)
  })

  it('warns in the proposal that an update is public', () => {
    renderView([operation({ ticketOperation: 'public_log', publicUpdate: true })])

    expect(within(proposal('public_log')).getByRole('note').textContent).toBe(label('public'))
  })

  it('marks the hidden characters of a request and approves the stored one', async () => {
    const row = operation({
      id: 'stored\u200B-id',
      connectionName: 'Itop\u202E Bitsentry',
      actionId: 'create\u200B_object',
      ticketOperation: undefined,
      target: 'https://itop\u202E.example/rest',
      input: {
        class: 'User\u200BRequest',
        fields: { title: 'Restart\u202E web\u200B server\u001B', 'ti\u200Btle': 'Delete web server' },
        note: '\u26A0\uFE0F Disk full \u{1F469}\u200D\u{1F4BB}',
      },
      customerReport: { id: 'report-1', channel: 'email', sender: 'ops\u202E@example.com', subject: 'Site\u200B down', receivedAt: null, timeZone: 'UTC', submittedBy: 'Agent\u200B one' },
    })
    const server = renderView([row], { refuse: 'Connection\u202E changed.' })

    for (const hidden of ['\u001B', '\u200B', '\u202E']) {
      expect(document.body.innerHTML).not.toContain(hidden)
    }
    const region = screen.getByRole('region', { name: 'create\uFFFD_object' })
    for (const value of ['Itop\uFFFD Bitsentry', 'https://itop\uFFFD.example/rest', 'User\uFFFDRequest', 'Restart\uFFFD web\uFFFD server\uFFFD', 'ti\uFFFDtle', 'Delete web server', 'ops\uFFFD@example.com', 'Site\uFFFD down', 'Agent\uFFFD one', '\u26A0\uFE0F Disk full \u{1F469}\u200D\u{1F4BB}']) {
      expect(within(region).getAllByText(value).length).toBeGreaterThan(0)
    }

    fireEvent.click(approveButton())
    expect((await screen.findByRole('alert')).textContent).toBe('Connection\uFFFD changed.')
    expect(server.requested).toEqual(['stored\u200B-id'])
  })

  it('shows both fields when their names differ only by a hidden character', () => {
    renderView([operation({ input: { 'na\u200Bme': 'web-01', 'na\u202Eme': 'web-02' } })])

    expect(screen.getByTitle('na\uFFFDme').nextElementSibling?.textContent).toBe('web-01')
    expect(screen.getByTitle('na\uFFFDme\uFFFD').nextElementSibling?.textContent).toBe('web-02')
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['na\uFFFDmeweb-01', 'na\uFFFDme\uFFFDweb-02'])
  })

  it('adds a marker to a name in the changes only when two different names look the same', () => {
    renderView([operation({ input: { fields: { title: 'web-01', 'na\u200Bme': 'web-02' }, title: 'web-03', 'na\u202Eme': 'web-04' } })])

    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['titleweb-01', 'na\uFFFDmeweb-02', 'titleweb-03', 'na\uFFFDme\uFFFDweb-04'])
  })

  it('keeps names inside a changed field apart when only a hidden character differs', () => {
    renderView([operation({ input: { host: { 'na\u200Bme': 'web-01', 'na\u202Eme': 'web-02' } } })])

    expect(screen.getByRole('listitem').textContent).toBe('host{"na\uFFFDme":"web-01","na\uFFFDme\uFFFD":"web-02"}')
  })

  it('does not fold records in the request or its result when only a hidden character differs', () => {
    const hosts = [{ name: 'web\u200B' }, { name: 'web\u202E' }, 'end']
    renderView([operation({ status: 'succeeded', input: { hosts }, result: { hosts } })])

    expect(screen.getAllByText('web\uFFFD')).toHaveLength(4)
    expect(screen.queryByText('×2')).toBeNull()
  })

  it('keeps names apart across the records of a list when only a hidden character differs', () => {
    renderView([operation({ input: { hosts: [{ 'na\u200Bme': 'web-01' }, { 'na\u202Eme': 'web-02' }] } })])

    expect(screen.getAllByRole('listitem')[0]?.textContent).toBe('hosts[{"na\uFFFDme":"web-01"},{"na\uFFFDme\uFFFD":"web-02"}]')
    expect(screen.getByTitle('na\uFFFDme').nextSibling?.textContent).toBe('web-01')
    expect(screen.getByTitle('na\uFFFDme\uFFFD').nextSibling?.textContent).toBe('web-02')
  })

  it('marks characters that a JSON text in the request holds as escapes', () => {
    const report = `{"summary":"${'a'.repeat(160)}","na\\u202Eme":"web-01","note":"\\u200Bhidden"}`
    renderView([operation({ status: 'succeeded', input: { report } })])

    fireEvent.click(screen.getByText('common.structured.fields'))
    expect(screen.getByTitle('na\uFFFDme')).toBeTruthy()
    expect(screen.getByText('\uFFFDhidden')).toBeTruthy()
  })

  it('marks each hidden character except inside an emoji', () => {
    for (const emoji of ['\u26A0\uFE0F', '\u26A0\uFE0E', '1\uFE0F\u20E3', '#\uFE0F\u20E3', '\u2764\uFE0F\u200D\u{1F525}', '\u{1F469}\u{1F3FD}\u200D\u{1F4BB}']) {
      expect(markHiddenCharacters(emoji)).toBe(emoji)
    }
    expect(markHiddenCharacters('\u26A0\uFE0F\uFE0F\u200Da')).toBe('\u26A0\uFE0F\uFFFD\uFFFDa')
    expect(markHiddenCharacters('web\uFE0F\u200D')).toBe('web\uFFFD\uFFFD')
    expect(markHiddenCharacters('1\uFE0F2\u20E3')).toBe('1\uFFFD2\u20E3')
    expect(markHiddenCharacters('OK \u2705\u200D')).toBe('OK \u2705\uFFFD')
    expect(markHiddenCharacters('\u{1F44D}\u{1F3FD}\uFE0F')).toBe('\u{1F44D}\u{1F3FD}\uFFFD')
    expect(markHiddenCharacters('a\u200D\u{1F4BB}\uFE0F')).toBe('a\uFFFD\u{1F4BB}\uFE0F')
    expect(markHiddenCharacters('\u2705\uFE0F\uFE0F')).toBe('\u2705\uFE0F\uFFFD')
    expect(markHiddenCharacters('\u{1F469}\u200D\u{1F4BB}\u200D')).toBe('\u{1F469}\u200D\u{1F4BB}\uFFFD')
    expect(markHiddenCharacters('web\u{1F02C}01')).toBe('web\uFFFD01')
    expect(markHiddenCharacters('\u{1F469}\u200D\u{1F02C}')).toBe('\u{1F469}\uFFFD\uFFFD')
    expect(markHiddenCharacters(undefined)).toBeUndefined()
  })

  it('offers no decision on a request with an unknown outcome and never shows it as a success', () => {
    renderView([operation({ status: 'uncertain', message: 'The remote system did not confirm success. Inspect the remote resource before retrying.' })])

    const region = proposal('create')
    expect(within(region).queryByRole('button', { name: label('approve') })).toBeNull()
    expect(within(region).queryByRole('button', { name: label('cancel') })).toBeNull()
    expect(within(region).getByText(/Inspect the remote resource/)).toBeTruthy()
    expect(within(region).queryByText(label('succeeded'))).toBeNull()
  })

  it('shows what iTop answered when it refused a create before writing', () => {
    const reason = 'Error: caller_id: No item found with criteria: name: Nobody (Nobody)'
    renderView([operation({ status: 'failed', message: 'refused_before_write', result: { code: 100, message: reason } })])

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('incidents.integrationRecovery.refusedBeforeWrite')
    expect(alert.textContent).toContain(reason)
  })

  it('says why an approval was refused and keeps the request waiting', async () => {
    const row = operation()
    const server = renderView([row], { refuse: 'Connection changed. Create a new preview.' })

    fireEvent.click(approveButton())

    expect((await screen.findByRole('alert')).textContent).toBe('Connection changed. Create a new preview.')
    expect(within(proposal('create')).getByText(label('proposed'))).toBeTruthy()
    expect(server.statuses()).toEqual({ [row.id]: 'proposed' })
  })
})

describe('non-iTop operations', () => {
  it('keeps every input in the technical details', () => {
    renderView([operation({
      pluginId: 'outline',
      connectionName: 'Team wiki',
      actionId: 'create_document',
      ticketOperation: undefined,
      input: { title: 'Postmortem', text: 'Body', id: 'doc-1', class: 'runbook', stimulus: 'draft', outputFields: 'id' },
    })])

    const details = screen.getByText(label('details')).closest('details') as HTMLDetailsElement
    for (const text of ['Postmortem', 'Body', 'doc-1', 'runbook', 'draft']) {
      expect(within(details).getAllByText(text).length).toBeGreaterThan(0)
    }
    expect(within(details).getByText(/^Output fields$/i)).toBeTruthy()
  })

  it('keeps a fields value that is not a field map instead of dropping it', () => {
    const { changes } = summarizeOperation(operation({ pluginId: 'outline', input: { fields: 'raw text' } }))

    expect(changes).toEqual([{ key: 'fields', value: 'raw text' }])
  })
})

describe('action approval policies', () => {
  it('requires a reference before a listed approver can approve', async () => {
    const row = operation({ requiredApproval: { mode: 'restricted', approverUserIds: [7] } })
    const server = renderView([row], { currentUserId: 7 })
    expect(approveButton().disabled).toBe(true)

    fireEvent.change(screen.getByLabelText(label('approvalReference')), { target: { value: 'CHG-1' } })
    fireEvent.click(approveButton())

    await waitFor(() => { expect(server.approvals).toEqual([{ id: row.id, closeRequested: false, reference: 'CHG-1' }]) })
  })

  it('does not let a user who is not a listed approver approve', () => {
    renderView([operation({ requiredApproval: { mode: 'restricted', approverUserIds: [7] } })], { currentUserId: 8 })

    fireEvent.change(screen.getByLabelText(label('approvalReference')), { target: { value: 'CHG-123' } })

    expect(approveButton().disabled).toBe(true)
  })

  it('blocks a policy-denied proposal while keeping cancellation available', () => {
    renderView([operation({ requiredApproval: { mode: 'deny', approverUserIds: [] } })])

    expect(screen.getByText(label('policyDenied'))).toBeTruthy()
    expect(approveButton().disabled).toBe(true)
    expect(cancelButton().disabled).toBe(false)
  })
})
