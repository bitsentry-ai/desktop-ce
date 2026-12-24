import { describe, expect, it, vi } from 'vitest'
import { createDesktopBitsentryApi } from '@bitsentry-ce/core/features/desktop/desktop-preload-bridge'

function llmCalls(managedLlm: boolean): string[] {
  const bridge = {
    platform: 'linux',
    versions: { electron: '1', chrome: '1', node: '1' },
    invoke: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn(),
    exposeInMainWorld: vi.fn(),
  }
  return Object.keys(createDesktopBitsentryApi({ bridge, managedLlm }).llm)
}

describe('desktop model lists', () => {
  it('lets the window request a model list from a server only in an edition with API key providers', () => {
    expect(llmCalls(false)).not.toContain('listModels')
    expect(llmCalls(true)).toContain('listModels')
  })
})
