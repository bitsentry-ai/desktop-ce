import { describe, expect, it, vi } from 'vitest'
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
]
const summarize: Actions = [{ id: 'step-1', type: 'llm', title: 'Summarize the logs', prompt: 'Summarize.' }]

function runbook(title: string, actions: Actions): RunbookRecord {
  return { id: 'rb-1', title, description: '', revisionNumber: 3, createdAt: '2026-10-05T09:00:00.000Z', updatedAt: '2026-10-05T09:00:00.000Z', actions }
}

function setup(saved: RunbookRecord, options: { modelCallsRunbook?: boolean; parameterValues?: Record<string, string> } = {}) {
  const execution: RunbookExecutionRecord = {
    executionId: EXECUTION_ID, runbookId: saved.id, runbookTitle: saved.title, status: 'running', startedAt: '2026-10-05T09:00:00.000Z', source: 'agent', steps: [],
  }
  const start = vi.fn(async (request: StartRequest) => ({
    executionId: EXECUTION_ID, resultId: 'result-1', deduplicated: false, execution,
    runbook: { id: request.runbookId, title: saved.title, revisionNumber: saved.revisionNumber },
  }))
  const chatWithTools = vi.fn<AgentRuntimeLlmAdapter['chatWithTools']>().mockResolvedValue({ content: 'Done.', toolCalls: [], toolProtocol: 'native_function_calling' })
  if (options.modelCallsRunbook === true) {
    chatWithTools.mockResolvedValueOnce({
      content: 'Calling the runbook.',
      toolProtocol: 'native_function_calling',
      toolCalls: [{ id: 'call-1', name: 'execute_runbook', args: { runbookId: saved.id, parameterValues: options.parameterValues ?? {} } }],
    })
  }
  const gateway: AgentRuntimeRunbookGateway = {
    listExecutable: async () => [saved],
    getRunbookContext: async () => { throw new Error('not used') },
    get: async () => execution,
    getLatestForIncidentThread: async () => null,
    waitForCompletion: async () => execution,
    start,
    subscribe: () => () => undefined,
    cancel: async () => undefined,
  }
  const service = new AgentRuntimeService(() => null, { chatWithTools }, gateway)
  const run = async (input: Pick<StartInput, 'prompt'> & Partial<StartInput>) => {
    const sessionId = await service.start({ incidentThreadId: INCIDENT, ...input })
    await vi.waitFor(() => { expect(service.getStatus(sessionId).state).toBe('COMPLETED') })
    return sessionId
  }
  const request = (sessionId: string) => {
    const calls = service.getSnapshot(sessionId).messages.flatMap((message) => message.kind === 'agent' ? message.toolCalls : [])
    return jsonObjectSchema.parse(JSON.parse(calls.find((call) => call.toolName === 'execute_runbook')?.output ?? '{}'))
  }
  return { service, start, run, request }
}

describe('agent runbook starts in Safe tools', () => {
  it.each([
    ['the agent calls the tool', 'Fix the web server.', true],
    ['the message names the runbook', 'Run Restart Nginx with service=web-1.', false],
  ])('asks with the name, steps and values before a change when %s', async (_name, prompt, modelCallsRunbook) => {
    const { service, start, run, request } = setup(runbook('Restart Nginx', restart), { modelCallsRunbook, parameterValues: { service: 'web-1' } })
    const asked = request(await run({ prompt, accessLevel: 'auto-accept-edits' }))
    expect(start).not.toHaveBeenCalled()
    expect(asked).toMatchObject({
      status: 'waiting_for_approval', runbookId: 'rb-1', runbookTitle: 'Restart Nginx', revisionNumber: 3,
      parameterValues: { service: 'web-1', token: '••••••', zone: '' },
    })

    const approvalId = String(asked.approvalId)
    await service.decideRunbookRun({ approvalId, approved: true })
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runbookId: 'rb-1', expectedRevisionNumber: 3, parameterValues: { service: 'web-1' } }))
    await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow('no longer waiting')
    expect(start).toHaveBeenCalledOnce()
  })

  it('starts nothing after a no', async () => {
    const { service, start, run, request } = setup(runbook('Restart Nginx', restart), { modelCallsRunbook: true })
    const approvalId = String(request(await run({ prompt: 'Fix the web server.' })).approvalId)
    await service.decideRunbookRun({ approvalId, approved: false })
    await expect(service.decideRunbookRun({ approvalId, approved: true })).rejects.toThrow('no longer waiting')
    expect(start).not.toHaveBeenCalled()
  })

  it.each([
    ['a runbook that only reads in Safe tools', summarize, 'auto-accept-edits', 1],
    ['an HTTP request in Safe tools', [{ id: 'step-1', type: 'http', title: 'Call', method: 'GET', url: 'https://ci.example/build' }], 'auto-accept-edits', 0],
    ['an unknown plugin action in Safe tools', [{ id: 'step-1', type: 'plugin', title: 'Plugin', pluginId: 'x', pluginActionId: 'y' }], 'auto-accept-edits', 0],
    ['a change in All tools', restart, 'full-access', 1],
  ] satisfies [string, Actions, StartInput['accessLevel'], number][])('decides on %s', async (_name, actions, accessLevel, starts) => {
    const { start, run } = setup(runbook('Check', actions), { modelCallsRunbook: true })
    await run({ prompt: 'Look into the incident.', accessLevel })
    expect(start).toHaveBeenCalledTimes(starts)
  })
})

describe('talking about a runbook', () => {
  it.each([
    'What does Health Check do?',
    'How do I run Health Check?',
    'What happens if I run Health Check?',
    'Explain Health Check to me and tell me who can start it.',
    'Run Health Check? No, tell me what it does first.',
    'Start Health Check documentation.',
    'Hey, can you please figure out what Health Check said?',
    'Can you run Health Check on a schedule?',
    'Run Health Check at 22:00 tonight.',
    '> Run Health Check\nWhat does this step mean',
  ])('never starts it: %s', async (prompt) => {
    const { start, run } = setup(runbook('Health Check', summarize))
    await run({ prompt, accessLevel: 'full-access' })
    expect(start).not.toHaveBeenCalled()
  })

  it.each(['Run Health Check.', 'Can you please run the Health Check runbook now?', 'run health check and tell me what it says'])('starts it on a clear request: %s', async (prompt) => {
    const { start, run } = setup(runbook('Health Check', summarize))
    await run({ prompt })
    expect(start).toHaveBeenCalledOnce()
  })
})
