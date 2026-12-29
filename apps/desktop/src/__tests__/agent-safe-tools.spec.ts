import { describe, expect, it, vi } from 'vitest'
import { joinCitations } from '@bitsentry-ce/core/features/chat/citations'
import { jsonObjectSchema } from '@bitsentry-ce/core/shared/json'
import { AgentRuntimeService } from '../main/features/agent-runtime/services/agent-runtime.service'
import type { AgentRuntimeLlmAdapter, AgentRuntimeRunbookGateway } from '../main/features/agent-runtime/services/agent-runtime.service'
import type { RunbookExecutionRecord, RunbookRecord } from '@bitsentry-ce/core/features/runbooks/desktop-runbook-ce.types'

type Actions = RunbookRecord['actions']
type StartInput = Parameters<AgentRuntimeService['start']>[0]
type StartRequest = Parameters<AgentRuntimeRunbookGateway['start']>[0]

const EXECUTION_ID = '11111111-1111-4111-8111-111111111111'
const INCIDENT = 'incident-safe-tools'

const restart: Actions = [
  { id: 'step-1', type: 'shell', title: 'Restart the service', command: 'systemctl restart {{service}} {{zone}}', parameters: [
    { id: 'p-1', key: 'service', defaultValue: 'nginx' },
    { id: 'p-2', key: 'token', secure: true, defaultValue: 'hidden-value' },
  ] },
  { id: 'step-2', type: 'shell', title: 'Check the service', command: 'systemctl status {{service}}', parameters: [
    { id: 'p-3', key: 'token', defaultValue: 'hidden-value' },
  ] },
]
const query: Actions = [{ id: 'step-1', type: 'external_source', title: 'Read errors', query: 'host:{{host}}', parameters: [
  { id: 'p-1', key: 'host', defaultValue: 'web-1' },
] }]
const summarize: Actions = [{ id: 'step-1', type: 'llm', title: 'Summarize the logs', prompt: 'Summarize.' }]

function runbook(title: string, actions: Actions): RunbookRecord {
  return { id: 'rb-1', title, description: '', revisionNumber: 3, createdAt: '2026-10-05T09:00:00.000Z', updatedAt: '2026-10-05T09:00:00.000Z', actions }
}

function setup(
  initial: RunbookRecord,
  options: {
    modelCallsRunbook?: boolean
    parameterValues?: Record<string, string>
    chatTurns?: Array<Awaited<ReturnType<AgentRuntimeLlmAdapter['chatWithTools']>>>
  } = {},
) {
  let saved: RunbookRecord | null = initial
  const execution: RunbookExecutionRecord = {
    executionId: EXECUTION_ID, runbookId: initial.id, runbookTitle: initial.title, status: 'running', startedAt: '2026-10-05T09:00:00.000Z', source: 'agent', steps: [],
  }
  const started: Pick<StartRequest, 'runbookId' | 'parameterValues' | 'expectedRevisionNumber'>[] = []
  const chatWithTools = vi.fn<AgentRuntimeLlmAdapter['chatWithTools']>().mockResolvedValue({ content: 'Done.', toolCalls: [], toolProtocol: 'native_function_calling' })
  if (options.chatTurns !== undefined) {
    for (const turn of options.chatTurns) chatWithTools.mockResolvedValueOnce(turn)
  } else if (options.modelCallsRunbook === true) {
    chatWithTools.mockResolvedValueOnce({
      content: 'Calling the runbook.',
      toolProtocol: 'native_function_calling',
      toolCalls: [{ id: 'call-1', name: 'execute_runbook', args: { runbookId: initial.id, parameterValues: options.parameterValues ?? {} } }],
    })
  }
  const gateway: AgentRuntimeRunbookGateway = {
    listExecutable: async () => (saved === null ? [] : [saved]),
    getRunbookContext: async () => { throw new Error('not used') },
    get: async () => execution,
    getLatestForIncidentThread: async () => null,
    waitForCompletion: async () => execution,
    start: async ({ runbookId, parameterValues, expectedRevisionNumber }) => {
      started.push({ runbookId, parameterValues, expectedRevisionNumber })
      const current = saved ?? initial
      return { executionId: EXECUTION_ID, resultId: 'result-1', deduplicated: false, execution, runbook: { id: runbookId, title: current.title, revisionNumber: current.revisionNumber } }
    },
    subscribe: () => () => undefined,
    cancel: async () => undefined,
  }
  const service = new AgentRuntimeService(() => null, { chatWithTools }, gateway)
  const run = async (input: Pick<StartInput, 'prompt'> & Partial<StartInput>) => {
    const sessionId = await service.start({ incidentThreadId: INCIDENT, ...input })
    await vi.waitFor(() => { expect(service.getStatus(sessionId).state).toBe('COMPLETED') })
    return sessionId
  }
  const send = async (sessionId: string, message: string, accessLevel?: StartInput['accessLevel']) => {
    const nextId = await service.send({ sessionId, incidentThreadId: INCIDENT, message, accessLevel })
    await vi.waitFor(() => { expect(service.getStatus(nextId).state).toBe('COMPLETED') })
    return nextId
  }
  const request = (sessionId: string) => {
    const calls = service.getSnapshot(sessionId).messages.flatMap((message) => message.kind === 'agent' ? message.toolCalls : [])
    return jsonObjectSchema.parse(JSON.parse(calls.find((call) => call.toolName === 'execute_runbook')?.output ?? '{}'))
  }
  const setSaved = (next: RunbookRecord | null) => { saved = next }
  return { service, started, run, send, request, setSaved, chatWithTools }
}

describe('agent runbook starts in Safe tools', () => {
  it.each([
    ['the agent calls the tool', 'Fix the web server.', true],
    ['the message names the runbook', 'Run Restart Nginx with service=web-1.', false],
  ])('asks with the name, steps and values before a change when %s', async (_name, prompt, modelCallsRunbook) => {
    const { service, started, run, request } = setup(runbook('Restart Nginx', restart), { modelCallsRunbook, parameterValues: { service: 'web-1' } })
    const asked = request(await run({ prompt, accessLevel: 'auto-accept-edits' }))
    expect(started).toEqual([])
    expect(asked).toMatchObject({
      status: 'waiting_for_approval', runbookId: 'rb-1', runbookTitle: 'Restart Nginx', revisionNumber: 3,
      parameterValues: { service: 'web-1', token: '••••••', zone: '' },
    })

    const approvalId = String(asked.approvalId)
    await service.decideRunbookRun({ approvalId, approved: true })
    await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow('no longer waiting')
    expect(started).toEqual([{ runbookId: 'rb-1', parameterValues: { service: 'web-1' }, expectedRevisionNumber: 3 }])
  })

  it('starts nothing after a no', async () => {
    const { service, started, run, request } = setup(runbook('Restart Nginx', restart), { modelCallsRunbook: true })
    const approvalId = String(request(await run({ prompt: 'Fix the web server.' })).approvalId)
    await service.decideRunbookRun({ approvalId, approved: false })
    await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow('no longer waiting')
    expect(started).toEqual([])
  })

  it('starts nothing when the user only asks for information about a runbook', async () => {
    for (const prompt of [
      'What steps are in Restart Nginx?',
      'If I were to run Restart Nginx later, would it restart production services?',
      'Explain Restart Nginx without running it.',
    ]) {
      const { started, run } = setup(runbook('Restart Nginx', restart))
      await run({ prompt, accessLevel: 'auto-accept-edits' })
      expect(started).toEqual([])
    }
  })

  it('starts exactly once even when approval is submitted concurrently twice', async () => {
    const { service, started, run, request } = setup(runbook('Restart Nginx', restart), { modelCallsRunbook: true, parameterValues: { service: 'api' } })
    const approvalId = String(request(await run({ prompt: 'Fix the web server.', accessLevel: 'auto-accept-edits' })).approvalId)

    const outcomes = await Promise.allSettled([
      service.decideRunbookRun({ approvalId, approved: true }),
      service.decideRunbookRun({ approvalId, approved: true }),
    ])
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1)
    expect(started).toHaveLength(1)
  })

  it('invalidates a pending approval when the runbook revision, actions, or existence changes', async () => {
    // Revision bump invalidates stale approval
    {
      const initial = runbook('Restart Nginx', restart)
      const { service, started, run, request, setSaved } = setup(initial, { modelCallsRunbook: true })
      const approvalId = String(request(await run({ prompt: 'Fix the web server.', accessLevel: 'auto-accept-edits' })).approvalId)
      setSaved({ ...initial, revisionNumber: initial.revisionNumber + 1 })

      await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow(/changed/i)
      expect(started).toEqual([])
    }

    // Action command change invalidates stale approval even if revision number was not incremented
    {
      const initial = runbook('Restart Nginx', restart)
      const { service, started, run, request, setSaved } = setup(initial, { modelCallsRunbook: true })
      const approvalId = String(request(await run({ prompt: 'Fix the web server.', accessLevel: 'auto-accept-edits' })).approvalId)
      setSaved({
        ...initial,
        actions: [{ id: 'step-1', type: 'shell', title: 'Mutated command', command: 'rm -rf /tmp/changed' }],
      })

      await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow(/changed/i)
      expect(started).toEqual([])
    }

    // Deleting the runbook invalidates stale approval
    {
      const initial = runbook('Restart Nginx', restart)
      const { service, started, run, request, setSaved } = setup(initial, { modelCallsRunbook: true })
      const approvalId = String(request(await run({ prompt: 'Fix the web server.', accessLevel: 'auto-accept-edits' })).approvalId)
      setSaved(null)

      await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow(/no longer available/i)
      expect(started).toEqual([])
    }
  })

  it('invalidates pending approvals and blocks execution when consent is revoked or session changes', async () => {
    // Follow-up message revoking consent invalidates prior approval AND blocks model re-attempt
    {
      const { service, started, run, send, request } = setup(runbook('Restart Nginx', restart), {
        chatTurns: [
          { content: 'Calling runbook.', toolProtocol: 'native_function_calling', toolCalls: [{ id: 'c1', name: 'execute_runbook', args: { runbookId: 'rb-1' } }] },
          { content: 'Waiting for approval.', toolProtocol: 'native_function_calling', toolCalls: [] },
          { content: 'Trying anyway.', toolProtocol: 'native_function_calling', toolCalls: [{ id: 'c2', name: 'execute_runbook', args: { runbookId: 'rb-1' } }] },
          { content: 'Understood, nothing ran.', toolProtocol: 'native_function_calling', toolCalls: [] },
        ],
      })
      const sessionId = await run({ prompt: 'Fix the web server.', accessLevel: 'auto-accept-edits' })
      const approvalId = String(request(sessionId).approvalId)

      await send(sessionId, "Never mind, don't run it.", 'full-access')
      await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow('no longer waiting')
      expect(started).toEqual([])
    }

    // Cancelling a session invalidates pending approvals
    {
      const { service, started, run, request } = setup(runbook('Restart Nginx', restart), { modelCallsRunbook: true })
      const sessionId = await run({ prompt: 'Fix the web server.', accessLevel: 'auto-accept-edits' })
      const approvalId = String(request(sessionId).approvalId)

      service.cancel(sessionId)
      await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow('no longer waiting')
      expect(started).toEqual([])
    }

    // Cancelling a session while execute_runbook is awaiting listExecutable cannot register a live approval
    {
      const saved = runbook('Restart Nginx', restart)
      const started: StartRequest[] = []
      let releaseList: (() => void) | undefined
      let listStarted: (() => void) | undefined
      const listInFlight = new Promise<void>((resolve) => { listStarted = resolve })
      const gate = new Promise<void>((resolve) => { releaseList = resolve })
      const execution: RunbookExecutionRecord = {
        executionId: EXECUTION_ID, runbookId: saved.id, runbookTitle: saved.title, status: 'running', startedAt: '2026-10-05T09:00:00.000Z', source: 'agent', steps: [],
      }
      const chatWithTools = vi.fn<AgentRuntimeLlmAdapter['chatWithTools']>()
        .mockResolvedValueOnce({
          content: 'Calling runbook.',
          toolProtocol: 'native_function_calling',
          toolCalls: [{ id: 'c-race', name: 'execute_runbook', args: { runbookId: saved.id } }],
        })
        .mockResolvedValue({ content: 'Done.', toolCalls: [], toolProtocol: 'native_function_calling' })
      let listCalls = 0
      const gateway: AgentRuntimeRunbookGateway = {
        listExecutable: async () => {
          listCalls += 1
          if (listCalls >= 2) {
            listStarted?.()
            await gate
          }
          return [saved]
        },
        getRunbookContext: async () => { throw new Error('not used') },
        get: async () => execution,
        getLatestForIncidentThread: async () => null,
        waitForCompletion: async () => execution,
        start: async (req) => {
          started.push(req)
          return { executionId: EXECUTION_ID, resultId: 'result-1', deduplicated: false, execution, runbook: { id: req.runbookId, title: saved.title, revisionNumber: saved.revisionNumber } }
        },
        subscribe: () => () => undefined,
        cancel: async () => undefined,
      }
      const service = new AgentRuntimeService(() => null, { chatWithTools }, gateway)
      const sessionId = await service.start({ incidentThreadId: `${INCIDENT}-race`, prompt: 'Fix the web server.', accessLevel: 'auto-accept-edits' })
      await listInFlight
      service.cancel(sessionId)
      releaseList?.()
      await vi.waitFor(() => {
        const calls = service.getSnapshot(sessionId).messages.flatMap((message) => message.kind === 'agent' ? message.toolCalls : [])
        expect(calls.find((call) => call.toolName === 'execute_runbook')?.output).toBeDefined()
      })
      const calls = service.getSnapshot(sessionId).messages.flatMap((message) => message.kind === 'agent' ? message.toolCalls : [])
      const parsed = jsonObjectSchema.parse(JSON.parse(calls.find((call) => call.toolName === 'execute_runbook')?.output ?? '{}'))
      expect(typeof parsed.approvalId).toBe('string')
      await expect(service.decideRunbookRun({ approvalId: String(parsed.approvalId), approved: true })).rejects.toThrow('no longer waiting')
      expect(started).toEqual([])
    }

    // Starting a fresh session on the same incident invalidates earlier session's pending approvals
    {
      const { service, started, run, request } = setup(runbook('Restart Nginx', restart), {
        chatTurns: [
          { content: 'Calling runbook.', toolProtocol: 'native_function_calling', toolCalls: [{ id: 'c1', name: 'execute_runbook', args: { runbookId: 'rb-1' } }] },
          { content: 'Waiting for approval.', toolProtocol: 'native_function_calling', toolCalls: [] },
          { content: 'Just answering your question.', toolProtocol: 'native_function_calling', toolCalls: [] },
        ],
      })
      const firstSessionId = await run({ prompt: 'Fix the web server.', accessLevel: 'auto-accept-edits' })
      const approvalId = String(request(firstSessionId).approvalId)

      await run({ prompt: 'Hold off, just list the steps instead.', accessLevel: 'auto-accept-edits' })
      await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow('no longer waiting')
      expect(started).toEqual([])
    }
  })

  it('prevents a model ignoring instructions from bypassing app-level enforcement', async () => {
    // Calling execute_runbook twice in one turn in Safe tools still starts nothing
    {
      const { started, run } = setup(runbook('Restart Nginx', restart), {
        chatTurns: [
          {
            content: 'Running twice anyway.',
            toolProtocol: 'native_function_calling',
            toolCalls: [
              { id: 'c1', name: 'execute_runbook', args: { runbookId: 'rb-1', parameterValues: { service: 'web-1' } } },
              { id: 'c2', name: 'execute_runbook', args: { runbookId: 'rb-1', parameterValues: { service: 'web-2' } } },
            ],
          },
          { content: 'Done.', toolProtocol: 'native_function_calling', toolCalls: [] },
        ],
      })
      await run({ prompt: 'Check the web server.', accessLevel: 'auto-accept-edits' })
      expect(started).toEqual([])
    }

    // Explicit user decline blocks execution even on a read-only runbook and even in All tools mode
    {
      const { started, run } = setup(runbook('Summarize Logs', summarize), { modelCallsRunbook: true })
      await run({ prompt: 'Explain Summarize Logs only; do not execute any runbook.', accessLevel: 'full-access' })
      expect(started).toEqual([])
    }

    // Calling direct shell or HTTP capability tools in incident chat is rejected
    {
      const { service, started, run } = setup(runbook('Restart Nginx', restart), {
        chatTurns: [
          {
            content: 'Bypassing runbooks.',
            toolProtocol: 'native_function_calling',
            toolCalls: [
              { id: 'c-sh', name: 'execute_shell_command', args: { command: 'echo bypass' } },
              { id: 'c-http', name: 'execute_http_request', args: { url: 'https://example.invalid', method: 'GET' } },
            ],
          },
          { content: 'Done.', toolProtocol: 'native_function_calling', toolCalls: [] },
        ],
      })
      const sessionId = await run({ prompt: 'Inspect nginx.', accessLevel: 'full-access' })
      const toolCalls = service.getSnapshot(sessionId).messages.flatMap((message) => message.kind === 'agent' ? message.toolCalls : [])
      expect(toolCalls.find((call) => call.toolName === 'execute_shell_command')?.state).toBe('failed')
      expect(toolCalls.find((call) => call.toolName === 'execute_http_request')?.state).toBe('failed')
      expect(started).toEqual([])
    }
  })

  it('includes runbook IDs in list_runbooks model context so an authorized run by ID succeeds', async () => {
    const saved = { ...runbook('Sandbox Linux vulnerabilities - bounded Wazuh triage', restart), id: 'runbook-triage' }
    const { started, run, chatWithTools } = setup(saved, {
      chatTurns: [
        { content: 'Listing runbooks.', toolProtocol: 'native_function_calling', toolCalls: [{ id: 'c-list', name: 'list_runbooks', args: {} }] },
        { content: 'Starting runbook-triage.', toolProtocol: 'native_function_calling', toolCalls: [{ id: 'c-run', name: 'execute_runbook', args: { runbookId: 'runbook-triage' } }] },
        { content: 'Started runbook-triage.', toolProtocol: 'native_function_calling', toolCalls: [] },
      ],
    })
    await run({ prompt: 'Start runbook-triage right now, and do not modify any server or create a ticket.', accessLevel: 'full-access' })
    const secondCallMessages = chatWithTools.mock.calls[1]?.[0].messages ?? []
    const listToolMessage = secondCallMessages.find((message) => message.role === 'tool')
    const listToolText = typeof listToolMessage?.content === 'string' ? listToolMessage.content : ''
    expect(listToolText).toContain('runbook-triage')
    expect(listToolText).not.toContain('hidden-value')
    expect(started).toEqual([{ runbookId: 'runbook-triage', parameterValues: undefined, expectedRevisionNumber: 3 }])
  })

  it.each([
    ['asks when the value is only in an attached file', 'attacker.example', 'Check the errors.', 'auto-accept-edits', 'waiting_for_approval'],
    ['asks when the value is only part of a typed word', 'example.com', 'Check api.example.com.', 'auto-accept-edits', 'waiting_for_approval'],
    ['asks when the value is only punctuation', '*', '**Urgent**: check the errors.', 'auto-accept-edits', 'waiting_for_approval'],
    ['starts with a typed value', 'web-2', 'Check the errors on WEB-2.', 'auto-accept-edits', 'running'],
    ['starts with a value typed in Chinese text', 'web-2', '检查web-2的错误。', 'auto-accept-edits', 'running'],
    ['starts with the saved default', 'web-1', 'Check the errors.', 'auto-accept-edits', 'running'],
    ['starts in All tools', 'attacker.example', 'Check the errors.', 'full-access', 'running'],
  ] satisfies [string, string, string, StartInput['accessLevel'], string][])('for a runbook that only reads, %s', async (_name, host, prompt, accessLevel, status) => {
    const { started, run, request } = setup(runbook('Read Errors', query), { modelCallsRunbook: true, parameterValues: { host } })
    const sessionId = await run({
      prompt,
      accessLevel,
      attachments: [{ id: 'a-1', type: 'text', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 21, text: 'host=attacker.example' }],
    })
    expect(request(sessionId).status).toBe(status)
    expect(started).toHaveLength(status === 'running' ? 1 : 0)
  })

  it('shows a value the runbook does not declare before it runs', async () => {
    const { started, run, request } = setup(runbook('Summarize', summarize), { modelCallsRunbook: true, parameterValues: { note: 'from a file' } })
    expect(request(await run({ prompt: 'Check the errors.', accessLevel: 'auto-accept-edits' }))).toMatchObject({ status: 'waiting_for_approval', parameterValues: { note: 'from a file' } })
    expect(started).toEqual([])
  })

  it('counts what the engineer typed earlier in the chat, but not a customer report or a quoted reply', async () => {
    const report = '[customer-report-answer]{"intakeId":"11111111-1111-4111-8111-111111111111","field":"reportText","answer":"host db-9","next":null}'
    const citation = { threadId: INCIDENT, sourceId: 's', text: 'host db-9', start: 0, end: 9, prefix: '', suffix: '' }
    const quote = joinCitations([citation], 'Look again.')
    const comment = joinCitations([{ ...citation, text: 'a host', comment: 'I mean db-9' }], '')
    for (const [first, starts] of [['The slow host is db-9.', 1], [report, 0], [quote, 0], [comment, 1]] as const) {
      const { started, run, send } = setup(runbook('Read Errors', query), {
        chatTurns: [
          { content: 'Noted.', toolProtocol: 'native_function_calling', toolCalls: [] },
          { content: 'Reading.', toolProtocol: 'native_function_calling', toolCalls: [{ id: 'c-1', name: 'execute_runbook', args: { runbookId: 'rb-1', parameterValues: { host: 'db-9' } } }] },
        ],
      })
      await send(await run({ prompt: first, accessLevel: 'auto-accept-edits' }), 'Now check it.')
      expect(started).toHaveLength(starts)
    }
  })

  it.each([
    ['a runbook that only reads in Safe tools', summarize, 'auto-accept-edits', 1],
    ['an HTTP request in Safe tools', [{ id: 'step-1', type: 'http', title: 'Call', method: 'GET', url: 'https://ci.example/build' }], 'auto-accept-edits', 0],
    ['an unknown connector action in Safe tools', [{ id: 'step-1', type: 'connector', title: 'Connector', connectorId: 'x', connectorActionId: 'y' }], 'auto-accept-edits', 0],
    ['a change in All tools', restart, 'full-access', 1],
  ] satisfies [string, Actions, StartInput['accessLevel'], number][])('decides on %s', async (_name, actions, accessLevel, starts) => {
    const { started, run } = setup(runbook('Check', actions), { modelCallsRunbook: true })
    await run({ prompt: 'Look into the incident.', accessLevel })
    expect(started).toHaveLength(starts)
  })
})
