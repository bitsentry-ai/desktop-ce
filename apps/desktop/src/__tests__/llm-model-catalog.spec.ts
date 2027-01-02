import { describe, expect, it } from 'vitest'
import { buildDesktopLocalProviderRecords } from '@bitsentry-ce/core/features/desktop/desktop-llm-provider-settings'
import { resolveSyncedDefaultModel } from '@bitsentry-ce/components/settings/resolveSyncedDefaultModel'

describe('local model catalog selection', () => {
  it('uses the persisted snapshot when live provider discovery fails', async () => {
    const records = await buildDesktopLocalProviderRecords({
      localAiProvider: {
        getSettings: () => ({
          claudeCode: { enabled: true },
          codex: { enabled: true },
          opencode: { enabled: false },
          antigravity: { enabled: false },
        }),
        isReady: () => true,
        listModels: async () => [],
      },
      primaryProviderKey: 'codex',
      normalizeModel: (_providerKey, model) => model,
      readModelSetting: async () => 'gpt-5.6-terra',
      readAvailableModels: async () => ['gpt-5.6-sol', 'gpt-5.6-terra'],
      resolveAvailableModels: async (providerKey) => {
        if (providerKey === 'codex') {
          throw new Error('Codex app-server unavailable')
        }

        return ['claude-sonnet']
      },
    })

    expect(records.codex?.availableModels).toEqual([
      'gpt-5.6-sol',
      'gpt-5.6-terra',
    ])
    expect(records.claude_code?.availableModels).toEqual(['claude-sonnet'])
  })

  it('replaces a removed saved model during sync', () => {
    expect(resolveSyncedDefaultModel('gpt-5.2-codex', [
      'gpt-5.6-sol',
      'gpt-5.6-terra',
    ])).toBe('gpt-5.6-sol')
    expect(resolveSyncedDefaultModel('', ['gpt-5.6-sol'])).toBe('')
    expect(resolveSyncedDefaultModel('gpt-5.6-terra', [
      'gpt-5.6-sol',
      'gpt-5.6-terra',
    ])).toBe('gpt-5.6-terra')
  })
})
