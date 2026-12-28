import { describe, expect, it, vi } from 'vitest'

import type { JsonObject } from '@bitsentry-ce/core/shared/json'
import { AgentRuntimeService } from '../main/features/agent-runtime/services/agent-runtime.service'
import type { AgentRuntimeLlmAdapter } from '../main/features/agent-runtime/services/agent-runtime.service'
import type { AgentQueuePersistence, StoredAgentQueue } from '@bitsentry-ce/core/features/agent-runtime'

type LlmChatRequest = Parameters<AgentRuntimeLlmAdapter['chatWithTools']>[0]
type LlmChatResponse = Awaited<ReturnType<AgentRuntimeLlmAdapter['chatWithTools']>>

const DIRECT_API = { providerKey: 'anthropic' as const, model: 'claude-test' }

function createScriptedLlm() {
  const calls: Array<{ messages: LlmChatRequest['messages']; respond: (content: string) => void }> = []
  const adapter = {
    chatWithTools: vi.fn((request: LlmChatRequest) => new Promise<LlmChatResponse>((resolve) => {
      calls.push({
        messages: [...request.messages],
        respond: (content) => { resolve({ content, toolCalls: [], toolProtocol: 'native_function_calling' }) },
      })
    })),
  } satisfies AgentRuntimeLlmAdapter
  return { adapter, calls }
}

function createMemoryStore(initial: Record<string, StoredAgentQueue> = {}) {
  const queues = new Map(Object.entries(initial))
  const store: AgentQueuePersistence = {
    load: (incidentThreadId) => Promise.resolve(queues.get(incidentThreadId) ?? null),
    save: (incidentThreadId, queue) => {
      if (queue.messages.length === 0) queues.delete(incidentThreadId)
      else queues.set(incidentThreadId, structuredClone(queue))
      return Promise.resolve()
    },
  }
  return { store, queues }
}

function createRuntime(adapter: AgentRuntimeLlmAdapter, store: AgentQueuePersistence, savedThread: JsonObject[] = []) {
  return new AgentRuntimeService(
    () => null, adapter, undefined, undefined, undefined, undefined, undefined, undefined,
    () => Promise.resolve(savedThread), undefined, store,
  )
}

const waitFor = (predicate: () => boolean) => vi.waitUntil(predicate, { timeout: 2_000, interval: 10 })

const storedQueue: StoredAgentQueue = {
  held: false,
  messages: [
    { id: '7c9e6679-7425-40de-944b-e07fc1f90ae7', input: { message: 'Then check memory.', llm: DIRECT_API, incidentThreadId: 'incident-1' }, queuedAt: '2026-10-19T10:00:00.000Z' },
    { id: '9b2f1c5e-3d4a-4e8b-9f6c-1a2b3c4d5e6f', input: { message: 'Then check load.', llm: DIRECT_API, incidentThreadId: 'incident-1' }, queuedAt: '2026-10-19T10:00:01.000Z' },
  ],
}

describe('agent runtime queue persistence', () => {
  it('saves the queue as it changes and clears it once it drains', async () => {
    const llm = createScriptedLlm()
    const { store, queues } = createMemoryStore()
    const runtime = createRuntime(llm.adapter, store)
    const sessionId = await runtime.start({ prompt: 'Check disk usage.', llm: DIRECT_API, incidentThreadId: 'incident-1' })
    await waitFor(() => llm.calls.length === 1)

    await runtime.send({ sessionId, message: 'Then check memory.' })
    await waitFor(() => queues.get('incident-1')?.messages.length === 1)
    expect(queues.get('incident-1')?.messages[0].input.message).toBe('Then check memory.')

    llm.calls[0].respond('Disk is fine.')
    await waitFor(() => llm.calls.length === 2)
    await waitFor(() => !queues.has('incident-1'))
  })

  it('brings a saved queue back paused after a restart, and runs it on resume with the earlier conversation', async () => {
    const llm = createScriptedLlm()
    const { store } = createMemoryStore({ 'incident-1': storedQueue })
    const runtime = createRuntime(llm.adapter, store, [
      { id: 'u1', kind: 'user', text: 'Check disk usage.' },
      { id: 'a1', kind: 'agent', iterations: [], activeIterationId: null, toolCalls: [], finalText: 'Disk is fine.', status: 'done' },
    ])

    const restored = await runtime.restoreQueue('incident-1')

    expect(restored?.snapshot.queueHeld).toBe(true)
    expect(restored?.snapshot.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    expect(restored?.snapshot.queuedMessages?.map((message) => message.text)).toEqual(['Then check memory.', 'Then check load.'])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(llm.calls).toHaveLength(0)

    runtime.updateQueue({ sessionId: restored!.sessionId, action: 'resume' })
    await waitFor(() => llm.calls.length === 1)
    const userMessages = llm.calls[0].messages.filter((message) => message.role === 'user')
    expect(userMessages.map((message) => message.content)).toEqual(['Check disk usage.', 'Then check memory.'])
    expect(llm.calls[0].messages.some((message) => message.role === 'assistant' && message.content === 'Disk is fine.')).toBe(true)
  })

  it('keeps a saved queue paused when a new message starts the incident again', async () => {
    const llm = createScriptedLlm()
    const { store, queues } = createMemoryStore({ 'incident-1': storedQueue })
    const runtime = createRuntime(llm.adapter, store)

    const sessionId = await runtime.start({ prompt: 'Start over.', llm: DIRECT_API, incidentThreadId: 'incident-1' })
    await waitFor(() => llm.calls.length === 1)
    llm.calls[0].respond('Started over.')
    await waitFor(() => runtime.getSnapshot(sessionId).threadState === 'COMPLETED')
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(llm.calls).toHaveLength(1)
    expect(runtime.getSnapshot(sessionId).queueHeld).toBe(true)
    expect(queues.get('incident-1')?.messages).toHaveLength(2)
  })

  it('keeps the saved messages when the first read of the queue fails', async () => {
    const llm = createScriptedLlm()
    const { store, queues } = createMemoryStore({ 'incident-1': storedQueue })
    let finishRecovery = () => {}
    vi.spyOn(store, 'load')
      .mockRejectedValueOnce(new Error('database is busy'))
      .mockImplementationOnce(() => new Promise((resolve) => { finishRecovery = () => { resolve(storedQueue) } }))
    const runtime = createRuntime(llm.adapter, store)

    const sessionId = await runtime.start({ prompt: 'Start over.', llm: DIRECT_API, incidentThreadId: 'incident-1' })
    await waitFor(() => llm.calls.length === 1)
    await runtime.send({ sessionId, message: 'And one more.' })
    await runtime.send({ sessionId, message: 'And the last one.' })
    finishRecovery()
    await waitFor(() => runtime.getSnapshot(sessionId).queuedMessages?.length === 4)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(queues.get('incident-1')?.messages.map((message) => message.input.message))
      .toEqual(['Then check memory.', 'Then check load.', 'And one more.', 'And the last one.'])
    expect(runtime.getSnapshot(sessionId).queueHeld).toBe(true)
  })
})
