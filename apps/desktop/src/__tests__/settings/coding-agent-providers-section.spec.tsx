// @vitest-environment jsdom

import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getCatalogModelIds } from '@bitsentry-ce/core/features/llm/modelCatalog'
import * as desktopApiModule from '@bitsentry-ce/components/services/desktop-api'
import { spyOnTranslation } from '../helpers/spyOnTranslation'

spyOnTranslation((key) => key)

const mocks = {
  detectBinary: vi.fn(),
  probe: vi.fn(),
  getProviders: vi.fn(),
  getSettings: vi.fn(),
  listModels: vi.fn(),
  saveProvider: vi.fn(),
  saveSettings: vi.fn(),
}

vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue({
  llm: {
    getProviders: mocks.getProviders,
    saveProvider: mocks.saveProvider,
    local: {
      getSettings: mocks.getSettings,
      saveSettings: mocks.saveSettings,
      detectBinary: mocks.detectBinary,
      probe: mocks.probe,
      listModels: mocks.listModels,
    },
  },
})

import {
  CodingAgentProvidersSection,
} from '@bitsentry-ce/components/settings/CodingAgentProvidersSection'

function withQueryClient(children: ReactNode) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
}

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  mocks.getSettings.mockResolvedValue({
    claudeCode: { enabled: true, binaryPath: 'claude' },
    codex: { enabled: true, binaryPath: 'codex', codexArgs: [] },
    opencode: { enabled: true, binaryPath: 'opencode', opencodeArgs: [] },
    antigravity: { enabled: true, binaryPath: 'agy' },
  })
  mocks.getProviders.mockResolvedValue({
    opencode: {
      model: 'opencode/big-pickle-v2',
      availableModels: [],
    },
  })
  mocks.listModels.mockReset()
  mocks.saveProvider.mockResolvedValue({ ok: true })
  mocks.saveSettings.mockResolvedValue({ ok: true })
})

describe('CodingAgentProvidersSection', () => {
  it('does not render editable providers before their settings load', async () => {
    let finish = () => {}
    mocks.getProviders.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({})
    }))
    mocks.saveSettings.mockClear()
    render(withQueryClient(<CodingAgentProvidersSection primaryAgent={null} isPrimarySelectionPending={false} onSetPrimaryAgent={vi.fn()} />))
    fireEvent.click(screen.getByRole('button', { name: /OpenCode/ }))
    expect(screen.queryByPlaceholderText('opencode')).toBeNull()

    await act(async () => { finish(); await Promise.resolve() })
    const input = await screen.findByPlaceholderText('opencode')
    expect(input).toHaveProperty('value', 'opencode')
    expect(mocks.saveSettings).not.toHaveBeenCalled()
  })

  it('keeps the detected binary and edits made while detection was running', async () => {
    let finishDetection = (_path: string) => {}
    mocks.detectBinary.mockImplementationOnce(() => new Promise<string>((resolve) => { finishDetection = resolve }))
    mocks.probe.mockResolvedValue({ status: 'ready', installed: true, version: '1', auth: { status: 'ready' } })
    render(withQueryClient(<CodingAgentProvidersSection primaryAgent={null} isPrimarySelectionPending={false} onSetPrimaryAgent={vi.fn()} />))
    fireEvent.click(screen.getByRole('button', { name: /OpenCode/ }))
    await waitFor(() => { expect(screen.getByRole('combobox')).toHaveProperty('value', 'opencode/big-pickle-v2') })
    vi.useFakeTimers()
    mocks.saveSettings.mockClear()
    try {
      fireEvent.change(screen.getByPlaceholderText('opencode'), { target: { value: 'typed-path' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.localCliProviders.detectAndTest' })) })
      fireEvent.change(screen.getByPlaceholderText('--pure'), { target: { value: '--new-arg' } })
      await act(async () => { finishDetection('/detected/opencode') })
      await act(async () => { await vi.advanceTimersByTimeAsync(600) })
      const patch = { opencode: { enabled: true, binaryPath: '/detected/opencode', opencodeArgs: ['--new-arg'] } }
      expect(mocks.saveSettings).toHaveBeenCalledTimes(2)
      expect(mocks.saveSettings.mock.calls).toEqual([[patch], [patch]])
      expect(screen.getByPlaceholderText('opencode')).toHaveProperty('value', '/detected/opencode')
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a saved OpenCode model that was retired, but does not offer it', async () => {
    mocks.getProviders.mockResolvedValue({
      opencode: { model: 'opencode/deepseek-v4-flash-free', availableModels: ['opencode/big-pickle'] },
    })
    render(withQueryClient(<CodingAgentProvidersSection primaryAgent={null} isPrimarySelectionPending={false} onSetPrimaryAgent={vi.fn()} />))
    fireEvent.click(await screen.findByRole('button', { name: /OpenCode/ }))

    const select = await screen.findByRole<HTMLSelectElement>('combobox')
    expect(select.value).toBe('opencode/deepseek-v4-flash-free')
    const offered = Array.from(select.options).filter((option) => !option.disabled).map((option) => option.value)
    expect(offered).toEqual(['', 'opencode/big-pickle'])
  })

  it('falls back to the current OpenCode model when discovery fails', async () => {
    const captureRendererException = vi.fn()
    mocks.listModels.mockRejectedValue(new Error('OpenCode model probe failed'))

    render(withQueryClient(
      <CodingAgentProvidersSection
        primaryAgent={null}
        isPrimarySelectionPending={false}
        onSetPrimaryAgent={vi.fn()}
        captureRendererException={captureRendererException}
      />,
    ))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /OpenCode/ })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /OpenCode/ }))
    await waitFor(() => {
      expect(screen.getByRole('combobox')).toHaveProperty(
        'value',
        'opencode/big-pickle-v2',
      )
    })

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.codingAgents.refreshModels',
      }),
    )

    await waitFor(() => {
      const saveCall = mocks.saveProvider.mock.calls.find(
        ([provider]) => provider === 'opencode',
      )
      expect(saveCall).toBeDefined()
      const availableModels = saveCall?.[1].availableModels as string[]
      expect(availableModels).toEqual(
        expect.arrayContaining(getCatalogModelIds('opencode')),
      )
      expect(availableModels).toContain('opencode/big-pickle-v2')
    })
    expect(screen.getByText('settings.localCliProviders.modelsNotLoaded')).toBeTruthy()
    expect(captureRendererException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ provider: 'opencode', operation: 'listModels' }),
    )
  })
})
