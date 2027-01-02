import { describe, expect, it } from 'vitest'

import { getRunbookActionRenderState } from '@bitsentry-ce/components/desktop/runbook/actionHelpers'

type RenderStateInput = Parameters<typeof getRunbookActionRenderState>[0]

function canSaveModel(modelId: string, llmModelOptions: RenderStateInput['llmModelOptions']): boolean {
  return getRunbookActionRenderState({
    action: { id: 'step-1', type: 'llm', title: 'Summarize', llmProviderKey: 'openrouter', llmModel: modelId },
    modelDropdownOpen: false,
    validErrorSourceIds: new Set(),
    validConnectorActionIdsByConnectorId: new Map(),
    llmModelOptions,
    selectableLlmProviderCount: 1,
    llmProviderLabelsByKey: { openrouter: 'OpenRouter' },
    errorSourcesLoading: false,
    errorSourceCount: 0,
    logFilterSamples: {},
    t: (key) => key,
  }).canSaveAction
}

describe('AI runbook step model', () => {
  // Models OpenRouter lists that the bundled catalog does not know.
  const modelId = 'example-lab/model-not-in-catalog'
  const listed = [{ providerKey: 'openrouter' as const, modelId }]

  it('can be saved with a model the provider lists', () => {
    expect(canSaveModel(modelId, listed)).toBe(true)
  })

  it('cannot be saved with a model the provider does not list', () => {
    expect(canSaveModel('example-lab/unknown', listed)).toBe(false)
  })
})
