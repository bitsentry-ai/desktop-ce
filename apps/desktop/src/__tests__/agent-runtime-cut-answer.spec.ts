import { afterEach, describe, expect, it, vi } from 'vitest'

import { ANSWER_CUT_MESSAGE } from '@bitsentry-ce/core/features/agent-runtime/types'
import { AgentLlmAdapterService } from '@bitsentry-ce/coding-agents/agent-llm-adapter.service'
import { AgentRuntimeService } from '../main/features/agent-runtime/services/agent-runtime.service'

const TEXT = 'The disk is full because'
const openAi = (reason: string) => ({ choices: [{ message: { content: TEXT }, finish_reason: reason }] })
const anthropic = (reason: string) => ({ content: [{ type: 'text', text: TEXT }], stop_reason: reason })
const gemini = (reason: string) => ({ candidates: [{ content: { parts: [{ text: TEXT }] }, finishReason: reason }] })
const stream = (reason: string) =>
  new Response(`data: {"choices":[{"delta":{"content":"${TEXT}"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"${reason}"}]}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
const failing = () => {
  const chunks = [`data: {"choices":[{"delta":{"content":"${TEXT}"}}]}\n\n`]
  return new Response(new ReadableStream({
    pull(controller) {
      const chunk = chunks.pop()
      if (chunk === undefined) controller.error(new Error('connection lost'))
      else controller.enqueue(new TextEncoder().encode(chunk))
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

afterEach(() => { vi.unstubAllGlobals() })

describe('an answer that the provider cut off', () => {
  it.each([
    ['groq', () => stream('length'), 'error'],
    ['groq', () => stream('stop'), 'done'],
    ['groq', failing, 'error'],
    ['groq', () => Response.json(openAi('content_filter')), 'error'],
    ['anthropic', () => Response.json(anthropic('max_tokens')), 'error'],
    ['anthropic', () => Response.json(anthropic('end_turn')), 'done'],
    ['gemini', () => Response.json(gemini('SAFETY')), 'error'],
    ['gemini', () => Response.json(gemini('STOP')), 'done'],
  ] as const)('keeps its text and is not shown as complete: %s %#', async (providerKey, reply, status) => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(reply())))
    const adapter = new AgentLlmAdapterService(
      { setting: { findUnique: vi.fn().mockResolvedValue(null) } },
      { getApiKey: () => Promise.resolve('key') },
    )
    const runtime = new AgentRuntimeService(() => null, adapter)
    const sessionId = await runtime.start({ prompt: 'Why did it stop?', llm: { providerKey } })

    await vi.waitFor(() => {
      expect(runtime.getSnapshot(sessionId).messages.at(-1)).toMatchObject({
        finalText: TEXT,
        status,
        ...(status === 'error' && { errorMsg: ANSWER_CUT_MESSAGE }),
      })
    })
  })
})
