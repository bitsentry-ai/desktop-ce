// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useMemo, useState, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelPicker } from '@bitsentry-ce/components/chat/ModelPicker'
import type { SavedProviderConfig } from '@bitsentry-ce/components/chat/types'
import { getProviderModelOptions } from '@bitsentry-ce/components/chat/utils'
import { useRunbookResourceData } from '@bitsentry-ce/components/desktop/runbook/useRunbookResourceData'
import {
  getProviderModelOptionsWithDiscovery,
  publishDiscoveredModels,
  useDiscoveredModels,
} from '@bitsentry-ce/components/llm/modelDiscovery'
import { resolveSyncedModelId } from '@bitsentry-ce/components/investigation/resolve-synced-model-id'
import { initI18nForTests } from './helpers/initI18nForTests'

initI18nForTests()

const listModels = vi.fn()

type BitsentryWindow = { bitsentry?: unknown }

function installDesktopApi(): void {
  ;(window as BitsentryWindow).bitsentry = {
    llm: {
      getProviders: vi.fn(async () => []),
      listModels,
    },
  }
}

function uninstallDesktopApi(): void {
  delete (window as BitsentryWindow).bitsentry
}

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

function withQueryClient(children: ReactNode) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
}

function renderPicker(config: SavedProviderConfig = createProviderConfig()): void {
  installDesktopApi()
  render(withQueryClient(
    <ModelPicker
      selectedProviderKey="anthropic"
      selectedModelId="claude-opus-4-7"
      onSelectProvider={vi.fn()}
      onSelectModel={vi.fn()}
      configuredProviderKeys={["anthropic"]}
      providerConfigs={{ anthropic: config }}
    />,
  ))
  fireEvent.click(screen.getByRole('button'))
}

function SelectionHarness() {
  const [selectedModelId, setSelectedModelId] = useState('claude-opus-4-7')
  const discoveredModels = useDiscoveredModels()
  const providerConfigs = useMemo(() => ({ anthropic: createProviderConfig() }), [])

  const nextModelId = resolveSyncedModelId(
    'anthropic',
    'anthropic',
    selectedModelId,
    providerConfigs.anthropic.model,
    getProviderModelOptionsWithDiscovery('anthropic', providerConfigs, discoveredModels),
  )
  if (nextModelId !== selectedModelId) setSelectedModelId(nextModelId)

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
    uninstallDesktopApi()
    publishDiscoveredModels('anthropic', [])
    publishDiscoveredModels('opencode', [])
    listModels.mockReset()
  })

  it('renders a live Anthropic model that is absent from the catalog', async () => {
    listModels.mockResolvedValue({
      providerKey: 'anthropic',
      models: ['claude-opus-4-9'],
      count: 1,
      fetchedAt: '2026-08-10T00:00:00.000Z',
    })

    renderPicker(createProviderConfig())

    expect(await screen.findByText('Claude Opus 4.9')).toBeTruthy()
    expect(getProviderModelOptionsWithDiscovery('anthropic', { anthropic: createProviderConfig() })).toContain('claude-opus-4-9')
    expect(screen.getAllByText('Claude Opus 4.7')).toHaveLength(2)
  })

  it('keeps a live model selected after the provider sync effect runs', async () => {
    listModels.mockResolvedValue({
      providerKey: 'anthropic',
      models: ['claude-opus-4-8'],
      count: 1,
      fetchedAt: '2026-08-10T00:00:00.000Z',
    })

    installDesktopApi()
    render(withQueryClient(<SelectionHarness />))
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
    listModels.mockRejectedValue(new Error('Anthropic API key is required'))

    renderPicker(createProviderConfig({ hasApiKey: false, apiKey: undefined }))

    expect((await screen.findAllByText('Claude Opus 4.7')).length).toBeGreaterThan(1)
    expect(screen.queryByText('Unable to load models')).toBeNull()
  })

  it('renders the unavailable state when live model loading fails', async () => {
    listModels.mockRejectedValue(new Error('Anthropic request failed'))

    renderPicker()

    expect(await screen.findByText('Unable to load models')).toBeTruthy()
  })

  it('offers only the models OpenCode lists, not a saved one it retired', async () => {
    const retired = 'opencode/deepseek-v4-flash-free'
    const config = createProviderConfig({ model: retired, availableModels: [retired, 'openai/gpt-5.5'] })
    ;(window as BitsentryWindow).bitsentry = {
      llm: { getProviders: async () => [], local: { listModels: async () => ['opencode/big-pickle'] } },
    }
    render(withQueryClient(
      <ModelPicker
        selectedProviderKey="opencode"
        selectedModelId=""
        onSelectProvider={vi.fn()}
        onSelectModel={vi.fn()}
        configuredProviderKeys={["opencode"]}
        providerConfigs={{ opencode: config }}
      />,
    ))
    fireEvent.click(screen.getByRole('button'))

    expect(await screen.findByText('Big Pickle')).toBeTruthy()
    expect(screen.queryByText('Deepseek V4 Flash Free')).toBeNull()
  })

  it('leaves a retired OpenCode default out of the chat and runbook models', async () => {
    const opencode = createProviderConfig({ model: 'opencode/deepseek-v4-flash-free', availableModels: ['opencode/big-pickle'] })
    ;(window as BitsentryWindow).bitsentry = { llm: { getProviders: async () => ({ opencode }) } }
    expect(getProviderModelOptions('opencode', { opencode })).toEqual(['opencode/big-pickle'])

    const ipcInvoke = async <T,>() => ({ data: [] }) as T
    const { result } = renderHook(() => useRunbookResourceData({ ipcInvoke }), { wrapper: ({ children }) => withQueryClient(children) })

    await waitFor(() => {
      expect(result.current.llmModelOptions.map((option) => option.modelId)).toEqual(['opencode/big-pickle'])
    })
  })

  it('resets the open panel and search and refocuses when the selected provider changes', async () => {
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
    const { rerender } = render(withQueryClient(picker))
    fireEvent.click(screen.getByRole('button', { name: 'Claude Opus 4.7' }))
    fireEvent.change(screen.getByPlaceholderText('Search models...'), {
      target: { value: 'claude' },
    })

    rerender(withQueryClient(
      <ModelPicker
        selectedProviderKey="openai"
        selectedModelId="gpt-5.6-terra"
        onSelectProvider={vi.fn()}
        onSelectModel={vi.fn()}
        configuredProviderKeys={["anthropic", "openai"]}
        providerConfigs={providerConfigs}
      />,
    ))

    expect((screen.getByPlaceholderText('Search models...') as HTMLInputElement).value).toBe('')
    expect(screen.getByText('OpenAI')).toBeTruthy()
    expect(screen.queryByText('Claude Opus 4.7')).toBeNull()
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByPlaceholderText('Search models...'))
    })
  })

  it("ignores a late rejection after switching providers", async () => {
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<never>((_, reject) => { rejectFirst = reject; });
    listModels.mockImplementation((providerKey: string) => providerKey === 'anthropic' ? first : Promise.resolve({ providerKey, models: ['gpt-5.6-terra'], count: 1, fetchedAt: '2026-08-10T00:00:00.000Z' }));
    installDesktopApi();
    render(withQueryClient(<ModelPicker
      selectedProviderKey="anthropic" selectedModelId="claude-opus-4-7" onSelectProvider={vi.fn()} onSelectModel={vi.fn()}
      configuredProviderKeys={["anthropic", "openai"]}
      providerConfigs={{ anthropic: createProviderConfig(), openai: createProviderConfig({ baseUrl: 'https://api.openai.com', model: 'gpt-5.6-terra' }) }}
    />));
    fireEvent.click(screen.getByRole('button', { name: 'Claude Opus 4.7' }));
    fireEvent.click(screen.getByTitle('OpenAI'));
    await waitFor(() => { expect(listModels).toHaveBeenCalledWith('openai', expect.anything()); });

    await act(async () => {
      rejectFirst(new Error('late'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText('Unable to load models')).toBeNull();
    expect(screen.getByText('OpenAI')).toBeTruthy();
  });

  it('shows the provider lock reason and refuses another provider during an active conversation', () => {
    const onSelectProvider = vi.fn()
    const onSelectModel = vi.fn()

    render(withQueryClient(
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
    ))

    fireEvent.click(screen.getByRole('button', { name: 'Claude Opus 4.7' }))

    expect(screen.getByText('Provider locked to Anthropic during active conversation')).toBeTruthy()

    const openAiProvider = screen.getByTitle('OpenAI')
    expect((openAiProvider as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(openAiProvider)
    expect(onSelectProvider).not.toHaveBeenCalled()
    expect(onSelectModel).not.toHaveBeenCalled()
  })
})
