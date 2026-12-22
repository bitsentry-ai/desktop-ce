import { describe, expect, it } from 'vitest'
import type { SavedProviderConfig } from '@bitsentry-ce/components/chat/types'
import { resolveIncidentModelSelection } from '@bitsentry-ce/components/investigation/provider-selection'
import { buildDesktopLocalProviderRecords } from '@bitsentry-ce/core/features/desktop/desktop-llm-provider-settings'
import { resolveSyncedDefaultModel } from '@bitsentry-ce/components/settings/resolveSyncedDefaultModel'

function providerConfig(
  model: string,
  availableModels: string[],
): SavedProviderConfig {
  return {
    hasApiKey: false,
    baseUrl: '',
    model,
    availableModels,
    isSelectable: true,
    isPrimary: false,
  }
}

describe('local model catalog selection', () => {
  it('falls back from an invalid incident lock to the synced default model', () => {
    const availableModels = [
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.5',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.3-codex-spark',
    ]

    expect(resolveIncidentModelSelection(
      'codex',
      {
        codex: providerConfig('gpt-5.6-terra', availableModels),
      },
      'gpt-5.2-codex',
    )).toEqual({
      modelId: 'gpt-5.6-terra',
      droppedModelId: 'gpt-5.2-codex',
    })
  })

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
