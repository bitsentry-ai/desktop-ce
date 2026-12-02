import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerDesktopManagedLlmModelHandler, type DesktopManagedLlmIpcMain } from '../main/platform/app/electron/register-desktop-managed-llm-model-handler'

type ModelListHandler = Parameters<DesktopManagedLlmIpcMain['handle']>[1]

describe('desktop managed LLM model handler', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('registers the CE IPC channel and returns live Anthropic models', async () => {
    const handlers = new Map<string, ModelListHandler>()
    const ipcMain: DesktopManagedLlmIpcMain = {
      handle(channel: string, handler: ModelListHandler) {
        handlers.set(channel, handler)
      },
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: 'claude-opus-4-8' }],
      has_more: false,
    }))))

    registerDesktopManagedLlmModelHandler(ipcMain)
    const handler = handlers.get('bitsentry:llm:listModels')
    if (handler === undefined) throw new Error('Model-list IPC handler was not registered')

    const result = await handler({}, 'anthropic', {
      apiKey: 'test-key',
      baseUrl: 'https://api.anthropic.com',
    })

    expect(result).toMatchObject({
      providerKey: 'anthropic',
      models: ['claude-opus-4-8'],
      count: 1,
    })
  })
})
