import { describe, expect, it } from 'vitest'

import { wrapUntrustedPromptData } from '@bitsentry-ce/core/shared/untrusted-prompt-data'
import {
  AgentRuntimeService,
  type AgentRuntimeLlmAdapter,
} from '../main/features/agent-runtime/services/agent-runtime.service'

type LlmChatRequest = Parameters<AgentRuntimeLlmAdapter['chatWithTools']>[0]

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const timeoutAt = Date.now() + 2_000
  while (Date.now() < timeoutAt) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for agent runtime')
}

const persistedThread = [
  { id: 'm-0', kind: 'user', text: 'Why is api-1 returning 502?' },
  {
    id: 'm-1',
    kind: 'agent',
    iterations: [{ id: 'it-1', startedAt: '2026-10-01T10:00:00.000Z', text: 'Disk is full', toolCallIds: [], status: 'done' }],
    activeIterationId: null,
    toolCalls: [],
    finalText: 'Disk is full on /var',
    status: 'done',
    customerReport: { title: 'Disk usage' },
  },
  { id: 'm-2', kind: 'user', text: 'Which directory?' },
  {
    id: 'm-3',
    kind: 'agent',
    iterations: [{ id: 'it-2', startedAt: '2026-10-01T10:01:00.000Z', text: 'Checking', toolCallIds: ['tool-1'], status: 'streaming' }],
    activeIterationId: 'it-2',
    toolCalls: [{ toolCallId: 'tool-1', toolName: 'execute_shell_command', state: 'running' }],
    finalText: null,
    status: 'streaming',
  },
]

describe('AgentRuntimeService incident restore', () => {
  it('continues a persisted incident thread when its live session is gone', async () => {
    const received: LlmChatRequest['messages'][] = []
    const adapter: AgentRuntimeLlmAdapter = {
      chatWithTools: async (request) => {
        received.push([...request.messages])
        return { content: 'Check /var/log', toolCalls: [], toolProtocol: 'native_function_calling' }
      },
    }
    const service = new AgentRuntimeService(
      () => null, adapter, undefined, undefined, undefined, undefined, undefined, undefined,
      async (incidentThreadId) => incidentThreadId === 'thread-1' ? persistedThread : [],
    )

    const sessionId = await service.send({ sessionId: 'session-before-restart', incidentThreadId: 'thread-1', message: 'What next?' })
    await waitForCondition(() => service.getStatus(sessionId).state === 'COMPLETED')

    expect(sessionId).toBe('session-before-restart')
    const messages = service.getSnapshot(sessionId).messages
    expect(messages.slice(0, 3)).toEqual(persistedThread.slice(0, 3))
    expect(messages[3]).toMatchObject({
      status: 'cancelled',
      activeIterationId: null,
      iterations: [{ status: 'error' }],
      toolCalls: [{ state: 'failed' }],
    })
    expect(messages.slice(4)).toMatchObject([
      { kind: 'user', text: 'What next?' },
      { kind: 'agent', status: 'done', finalText: 'Check /var/log' },
    ])
    expect(received[0].filter(({ role }) => role !== 'system')).toEqual([
      { role: 'user', content: 'Why is api-1 returning 502?' },
      { role: 'assistant', content: 'Disk is full on /var' },
      { role: 'user', content: 'Which directory?' },
      { role: 'assistant', content: `Tool calls in this turn:\n- execute_shell_command() [failed]:\n${wrapUntrustedPromptData('Interrupted before the response finished.')}\n\nChecking` },
      { role: 'user', content: 'What next?' },
    ])
  })

  it('tells the model a request the engineer stopped before the restart is cancelled', async () => {
    const received: LlmChatRequest['messages'][] = []
    const adapter: AgentRuntimeLlmAdapter = {
      chatWithTools: async (request) => {
        received.push([...request.messages])
        return { content: 'Time since boot.', toolCalls: [], toolProtocol: 'native_function_calling' }
      },
    }
    const stoppedThread = [
      { id: 'm-0', kind: 'user', text: 'Restart the worker.' },
      {
        id: 'm-1', kind: 'agent', iterations: [], activeIterationId: null, toolCalls: [], finalText: null,
        status: 'cancelled', errorMsg: 'Session cancelled by user or timeout',
      },
    ]
    const service = new AgentRuntimeService(
      () => null, adapter, undefined, undefined, undefined, undefined, undefined, undefined,
      async () => stoppedThread,
    )

    const sessionId = await service.send({ sessionId: 'session-before-restart', incidentThreadId: 'thread-1', message: 'What does uptime mean?' })
    await waitForCondition(() => service.getStatus(sessionId).state === 'COMPLETED')

    expect(received[0].filter(({ role }) => role !== 'system')).toMatchObject([
      { role: 'user', content: 'Restart the worker.' },
      { role: 'assistant', content: expect.stringMatching(/stopped this request.*do not continue or repeat it/i) },
      { role: 'user', content: 'What does uptime mean?' },
    ])
  })

  it('keeps the saved history when the renderer starts a new turn for an incident after a restart', async () => {
    const adapter: AgentRuntimeLlmAdapter = {
      chatWithTools: async () => ({ content: 'Rotate the logs', toolCalls: [], toolProtocol: 'native_function_calling' }),
    }
    const service = new AgentRuntimeService(
      () => null, adapter, undefined, undefined, undefined, undefined, undefined, undefined,
      async () => persistedThread.slice(0, 2),
    )

    const sessionId = await service.start({ incidentThreadId: 'thread-1', prompt: 'How do I free space?' })
    await waitForCondition(() => service.getStatus(sessionId).state === 'COMPLETED')

    expect(service.getSnapshot(sessionId).messages).toMatchObject([
      persistedThread[0],
      { kind: 'agent', finalText: 'Disk is full on /var' },
      { kind: 'user', text: 'How do I free space?' },
      { kind: 'agent', status: 'done', finalText: 'Rotate the logs' },
    ])
  })

  it('saves the streamed reply and retries a failed save on destroy', async () => {
    let onDelta: ((delta: { type: 'text'; text: string }) => void) | undefined
    const adapter: AgentRuntimeLlmAdapter = {
      chatWithTools: (input) => {
        onDelta = input.onDelta
        return new Promise((_resolve, reject) => { input.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }) })
      },
    }
    // Applies each save like the SQLite store does: changed indexes only, or the whole list.
    const stored: unknown[] = []
    let failSaves = false
    let saveFailed = false
    const service = new AgentRuntimeService(
      () => null, adapter, undefined, undefined, undefined, undefined, undefined, undefined,
      async () => [],
      async (incidentThreadId, messages, changedIndexes) => {
        if (failSaves) {
          saveFailed = true
          throw new Error('disk busy')
        }
        if (incidentThreadId !== 'thread-1') return
        const indexes = changedIndexes ?? messages.map((_, index) => index)
        if (changedIndexes === undefined) stored.length = messages.length
        for (const index of indexes) stored[index] = messages[index]
      },
    )

    const sessionId = await service.start({ incidentThreadId: 'thread-1', prompt: 'Why is the disk full?' })
    await waitForCondition(() => onDelta !== undefined)
    await new Promise((resolve) => setTimeout(resolve, 20))
    onDelta?.({ type: 'text', text: 'Checking ' })
    onDelta?.({ type: 'text', text: '/var' })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(stored).toMatchObject([
      { kind: 'user', text: 'Why is the disk full?' },
      { kind: 'agent', iterations: [{ text: 'Checking /var' }] },
    ])

    failSaves = true
    service.cancel(sessionId)
    await waitForCondition(() => saveFailed)
    await new Promise((resolve) => setTimeout(resolve, 50))
    failSaves = false
    const messages = service.getSnapshot(sessionId).messages
    await service.destroy()
    expect(stored).toEqual(messages)
    expect(stored).toMatchObject([
      { kind: 'user', text: 'Why is the disk full?' },
      { kind: 'agent', iterations: [{ text: 'Checking /var' }] },
    ])
  })
})
