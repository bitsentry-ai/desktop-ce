import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerDesktopManagedLlmModelHandler, type DesktopManagedLlmIpcMain } from '../main/platform/app/electron/register-desktop-managed-llm-model-handler'

type ModelListHandler = Parameters<DesktopManagedLlmIpcMain['handle']>[1]

function registerHandler(): ModelListHandler {
  let handler: ModelListHandler | undefined
  registerDesktopManagedLlmModelHandler({ handle: (channel, listener) => { if (channel === 'bitsentry:llm:listModels') handler = listener } })
  if (handler === undefined) throw new Error('Model-list IPC handler was not registered')
  return handler
}

describe('desktop managed LLM model handler', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('registers the CE IPC channel and returns live Anthropic models', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: 'claude-opus-4-8' }],
      has_more: false,
    }))))

    const result = await registerHandler()({}, 'anthropic', {
      apiKey: 'test-key',
      baseUrl: 'https://api.anthropic.com',
    })

    expect(result).toMatchObject({
      providerKey: 'anthropic',
      models: ['claude-opus-4-8'],
      count: 1,
    })
  })

  it.each(['openai', 'gemini'])('hides the key when %s repeats it in its error', async (providerKey) => {
    const apiKey = 'refused+key!/0123456789='
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(new Response(JSON.stringify({
      error: { message: `The key ${apiKey} is not valid for ${url}` },
    }), { status: 401 }))))

    const error = await registerHandler()({}, providerKey, { apiKey }).catch(String)

    expect(error).toContain('The key [secure:api-key] is not valid for https://')
    expect(error).not.toContain('0123456789')
  })
})
