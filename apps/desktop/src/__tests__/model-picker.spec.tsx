// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useMemo, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelPicker } from '@bitsentry-ce/components/chat/ModelPicker'
import type { SavedProviderConfig } from '@bitsentry-ce/components/chat/types'
import {
  clearDiscoveredModels,
  getProviderModelOptionsWithDiscovery,
  useDiscoveredModels,
} from '@bitsentry-ce/components/llm/modelDiscovery'
import { resolveSyncedModelId } from '@bitsentry-ce/components/investigation/provider-selection'

const mocks = vi.hoisted(() => ({
  getDesktopApi: vi.fn(),
  listModels: vi.fn(),
}))

vi.mock('../../../../packages/components/src/services/desktop-api', () => ({
  getDesktopApi: mocks.getDesktopApi,
}))

vi.mock('@bitsentry-ce/i18n', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { provider?: string }) => ({
      'common.modelPicker.modelsUnavailable': 'Unable to load models',
      'common.modelPicker.noModelsFound': 'No models found',
      'common.modelPicker.searchModels': 'Search models...',
      'common.modelPicker.addToFavorites': 'Add to favorites',
      'common.modelPicker.removeFromFavorites': 'Remove from favorites',
      'common.modelPicker.providerLockedDuringActiveConversation': 'Provider locked to {{provider}} during active conversation',
      'common.incidents.selectModel': 'Select model',
    }[key] ?? key).replace('{{provider}}', options?.provider ?? ''),
  }),
}))

function createProviderConfig(overrides: Partial<SavedProviderConfig> = {}): SavedProviderConfig {
  return {
    hasApiKey: true,
    apiKey: 'test-key',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-opus-4-7',
    availableModels: [],
    isSelectable: true,
    isPrimary: true,
    ...overrides,
  }
}

function renderPicker(config: SavedProviderConfig = createProviderConfig()): void {
  mocks.getDesktopApi.mockReturnValue({
    llm: { listModels: mocks.listModels },
  })
  render(
    <ModelPicker
      selectedProviderKey="anthropic"
      selectedModelId="claude-opus-4-7"
      onSelectProvider={vi.fn()}
      onSelectModel={vi.fn()}
      configuredProviderKeys={["anthropic"]}
      providerConfigs={{ anthropic: config }}
    />,
  )
  fireEvent.click(screen.getByRole('button'))
}

function SelectionHarness() {
  const [selectedModelId, setSelectedModelId] = useState('claude-opus-4-7')
  const discoveredModels = useDiscoveredModels()
  const providerConfigs = useMemo(() => ({ anthropic: createProviderConfig() }), [])

  useEffect(() => {
    const options = getProviderModelOptionsWithDiscovery(
      'anthropic',
      providerConfigs,
      discoveredModels,
    )
    const nextModelId = resolveSyncedModelId(
      'anthropic',
      'anthropic',
      selectedModelId,
      providerConfigs.anthropic.model,
      options,
    )
    if (nextModelId !== selectedModelId) setSelectedModelId(nextModelId)
  }, [discoveredModels, providerConfigs, selectedModelId])

  return (
    <ModelPicker
      selectedProviderKey="anthropic"
      selectedModelId={selectedModelId}
      onSelectProvider={vi.fn()}
      onSelectModel={setSelectedModelId}
      onSelectModelSelection={(_, modelId) => { setSelectedModelId(modelId) }}
      configuredProviderKeys={["anthropic"]}
      providerConfigs={providerConfigs}
    />
  )
}

describe('ModelPicker live API models', () => {
  afterEach(() => {
    cleanup()
    clearDiscoveredModels('anthropic')
    mocks.getDesktopApi.mockReset()
    mocks.listModels.mockReset()
  })

  it('renders a live Anthropic model that is absent from the catalog', async () => {
    mocks.listModels.mockResolvedValue({
      providerKey: 'anthropic',
      models: ['claude-opus-4-8'],
      count: 1,
      fetchedAt: '2026-08-10T00:00:00.000Z',
    })

    renderPicker()

    expect(await screen.findByText('Claude Opus 4.8')).toBeTruthy()
    expect(screen.getAllByText('Claude Opus 4.7')).toHaveLength(2)
  })

  it('keeps a live model selected after the provider sync effect runs', async () => {
    mocks.listModels.mockResolvedValue({
      providerKey: 'anthropic',
      models: ['claude-opus-4-8'],
      count: 1,
      fetchedAt: '2026-08-10T00:00:00.000Z',
    })

    mocks.getDesktopApi.mockReturnValue({
      llm: { listModels: mocks.listModels },
    })
    render(<SelectionHarness />)
    fireEvent.click(screen.getByRole('button'))

    const liveModel = await screen.findByText('Claude Opus 4.8')
    fireEvent.click(liveModel.closest('button') ?? liveModel)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Claude Opus 4.8' })).toBeTruthy()
    })
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(screen.getByRole('button', { name: 'Claude Opus 4.8' })).toBeTruthy()
  })

  it('silently falls back to the catalog when the API key is missing', async () => {
    mocks.listModels.mockRejectedValue(new Error('Anthropic API key is required'))

    renderPicker(createProviderConfig({ hasApiKey: false, apiKey: undefined }))

    expect((await screen.findAllByText('Claude Opus 4.7')).length).toBeGreaterThan(1)
    expect(screen.queryByText('Unable to load models')).toBeNull()
  })

  it('renders the unavailable state when live model loading fails', async () => {
    mocks.listModels.mockRejectedValue(new Error('Anthropic request failed'))

    renderPicker()

    expect(await screen.findByText('Unable to load models')).toBeTruthy()
  })

  it('resets the open panel and search when the selected provider changes', () => {
    const providerConfigs = {
      anthropic: createProviderConfig(),
      openai: createProviderConfig({
        baseUrl: 'https://api.openai.com',
        model: 'gpt-5.6-terra',
        availableModels: ['gpt-5.6-terra'],
      }),
    }
    const picker = (
      <ModelPicker
        selectedProviderKey="anthropic"
        selectedModelId="claude-opus-4-7"
        onSelectProvider={vi.fn()}
        onSelectModel={vi.fn()}
        configuredProviderKeys={["anthropic", "openai"]}
        providerConfigs={providerConfigs}
      />
    )
    const { rerender } = render(picker)
    fireEvent.click(screen.getByRole('button', { name: 'Claude Opus 4.7' }))
    fireEvent.change(screen.getByPlaceholderText('Search models...'), {
      target: { value: 'claude' },
    })

    rerender(
      <ModelPicker
        selectedProviderKey="openai"
        selectedModelId="gpt-5.6-terra"
        onSelectProvider={vi.fn()}
        onSelectModel={vi.fn()}
        configuredProviderKeys={["anthropic", "openai"]}
        providerConfigs={providerConfigs}
      />,
    )

    expect((screen.getByPlaceholderText('Search models...') as HTMLInputElement).value).toBe('')
    expect(screen.getByText('OpenAI')).toBeTruthy()
    expect(screen.queryByText('Claude Opus 4.7')).toBeNull()
  })

  it('shows the provider lock reason and refuses another provider during an active conversation', () => {
    const onSelectProvider = vi.fn()
    const onSelectModel = vi.fn()

    render(
      <ModelPicker
        selectedProviderKey="anthropic"
        selectedModelId="claude-opus-4-7"
        onSelectProvider={onSelectProvider}
        onSelectModel={onSelectModel}
        configuredProviderKeys={["anthropic", "openai"]}
        providerConfigs={{
          anthropic: createProviderConfig(),
          openai: createProviderConfig({
            baseUrl: 'https://api.openai.com',
            model: 'gpt-5.6-terra',
          }),
        }}
        threadStatus="completed"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Claude Opus 4.7' }))

    expect(screen.getByText('Provider locked to Anthropic during active conversation')).toBeTruthy()

    const openAiProvider = screen.getByTitle('OpenAI')
    expect((openAiProvider as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(openAiProvider)
    expect(onSelectProvider).not.toHaveBeenCalled()
    expect(onSelectModel).not.toHaveBeenCalled()
  })
})
