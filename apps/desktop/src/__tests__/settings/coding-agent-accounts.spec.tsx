// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount, AgentSignInState } from '@bitsentry-ce/core/features/agent-usage'
import type { JsonObject } from '@bitsentry-ce/core/shared/json'
import * as desktopApiModule from '@bitsentry-ce/components/services/desktop-api'
import { spyOnTranslation } from '../helpers/spyOnTranslation'

spyOnTranslation((key: string, options?: JsonObject) => {
  if (options === undefined) return key
  return `${key}|${JSON.stringify(options)}`
})

import {
  CodingAgentAccountRow,
  CodingAgentSignInFlowPanel,
  CodingAgentUsageAccessRow,
  type CodingAgentAccountRowProps,
} from '@bitsentry-ce/components/settings/CodingAgentAccountRows'
import { getCodingAgent } from '@bitsentry-ce/components/settings/codingAgentRegistry'
import { clearAgentSignInState, maskEmail, publishAgentSignInState } from '@bitsentry-ce/components/settings/codingAgentAccounts'
import { getToastSnapshot } from '@bitsentry-ce/components/hooks/use-toast'
import {
  CodingAgentProvidersSection,
  getCodingAgentListMeta,
} from '@bitsentry-ce/components/settings/CodingAgentProvidersSection'

const codex = getCodingAgent('codex')
const opencode = getCodingAgent('opencode')
const t = (key: string, options?: JsonObject) => (options === undefined ? key : `${key}|${JSON.stringify(options)}`)

function account(overrides: Partial<AgentAccount> = {}): AgentAccount {
  return {
    provider: 'codex',
    installed: true,
    version: '1.0.0',
    signedIn: false,
    canSignIn: true,
    canSignOut: true,
    ...overrides,
  }
}

function rowProps(overrides: Partial<CodingAgentAccountRowProps> = {}): CodingAgentAccountRowProps {
  return {
    agent: codex,
    account: account(),
    accountError: null,
    signInState: undefined,
    signOutPending: false,
    onSignIn: vi.fn(),
    onCancelSignIn: vi.fn(),
    onSignOut: vi.fn(),
    onCheckAgain: vi.fn(),
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  for (const provider of ['codex', 'claude_code', 'opencode', 'antigravity'] as const) clearAgentSignInState(provider)
})

describe('coding agent list meta', () => {
  const base = { installed: true, enabled: true, signingIn: false, account: undefined, probe: undefined }

  it('says each state in words', () => {
    expect(getCodingAgentListMeta(t, codex, { ...base, installed: false })).toBe('settings.codingAgents.notInstalled')
    expect(getCodingAgentListMeta(t, codex, { ...base, enabled: false })).toBe('settings.codingAgents.off')
    expect(getCodingAgentListMeta(t, codex, { ...base, signingIn: true })).toBe('settings.codingAgents.signingIn')
    expect(getCodingAgentListMeta(t, codex, { ...base, account: account({ signedIn: true, plan: 'ChatGPT Plus' }) }))
      .toBe('settings.codingAgents.signedInWithPlan|{"plan":"ChatGPT Plus"}')
    expect(getCodingAgentListMeta(t, codex, { ...base, account: account({ signedIn: true }) })).toBe('settings.codingAgents.signedIn')
    expect(getCodingAgentListMeta(t, codex, { ...base, account: account({ signedIn: false }) })).toBe('settings.codingAgents.notSignedIn')
    expect(getCodingAgentListMeta(t, codex, { ...base, account: account({ signedIn: null }) })).toBe('settings.codingAgents.couldNotCheck')
    expect(getCodingAgentListMeta(t, opencode, {
      ...base,
      account: account({ provider: 'opencode', canSignIn: false, notice: { code: 'account_providers_connected', count: 3 } }),
    })).toBe('settings.codingAgents.notice.providersConnected|{"count":3}')
  })

  it('falls back to the probe when the account bridge is missing', () => {
    const probe = { installed: true, version: '1', status: 'ready' as const, auth: { status: 'authenticated' as const } }
    expect(getCodingAgentListMeta(t, codex, { ...base, probe })).toBe('settings.codingAgents.signedIn')
    expect(getCodingAgentListMeta(t, codex, { ...base, probe: { ...probe, auth: { status: 'unauthenticated' } } }))
      .toBe('settings.codingAgents.notSignedIn')
    expect(getCodingAgentListMeta(t, codex, base)).toBe('settings.codingAgents.couldNotCheck')
  })
})

describe('CodingAgentAccountRow', () => {
  it('masks the signed-in address until it is clicked, and hides it again', () => {
    render(<CodingAgentAccountRow {...rowProps({ account: account({ signedIn: true, email: 'jane@example.com', plan: 'Claude Max' }) })} />)
    expect(maskEmail('jane@example.com')).toBe('j•••@example.com')
    const address = screen.getByRole('button', { name: 'settings.codingAgents.showAddress' })
    expect(address.textContent).toBe('j•••@example.com')
    fireEvent.click(address)
    expect(screen.getByRole('button', { name: 'settings.codingAgents.hideAddress' }).textContent).toBe('jane@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'settings.codingAgents.hideAddress' }))
    expect(screen.getByRole('button', { name: 'settings.codingAgents.showAddress' }).textContent).toBe('j•••@example.com')
    expect(screen.getByText('settings.codingAgents.planSubscription|{"plan":"Claude Max"}')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'settings.codingAgents.changeAccount' })).toBeTruthy()
  })

  it('says API key when the agent signs in with a key', () => {
    render(<CodingAgentAccountRow {...rowProps({ account: account({ signedIn: true, method: 'api_key' }) })} />)
    expect(screen.getByText('settings.codingAgents.signedIn')).toBeTruthy()
    expect(screen.getByText('settings.codingAgents.apiKey')).toBeTruthy()
  })

  it('offers sign in when not signed in', () => {
    const onSignIn = vi.fn()
    render(<CodingAgentAccountRow {...rowProps({ onSignIn })} />)
    expect(screen.getByText('settings.codingAgents.notSignedIn')).toBeTruthy()
    expect(screen.getByText('settings.codingAgents.signInWithAccount|{"provider":"Codex"}')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'settings.codingAgents.signIn' }))
    expect(onSignIn).toHaveBeenCalledTimes(1)
  })

  it('explains that OpenCode signs in itself and offers no account buttons', () => {
    render(<CodingAgentAccountRow {...rowProps({
      agent: opencode,
      account: account({ provider: 'opencode', canSignIn: false, canSignOut: false, signedIn: true, notice: { code: 'account_providers_connected', count: 3 } }),
    })} />)
    expect(screen.getByText('settings.codingAgents.openCodeSignsInItself')).toBeTruthy()
    expect(screen.getByText('opencode auth login')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'settings.codingAgents.copyCommand' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'settings.codingAgents.signIn' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'settings.codingAgents.signOut' })).toBeNull()
  })

  it('says when the agent is not installed', () => {
    render(<CodingAgentAccountRow {...rowProps({ account: account({ installed: false }) })} />)
    expect(screen.getByText('settings.codingAgents.notInstalled')).toBeTruthy()
    expect(screen.getByText('settings.localCliProviders.binaryNotFoundOnPath|{"binary":"codex"}')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('says it could not check, with the reason and a way to check again', () => {
    const onCheckAgain = vi.fn()
    render(<CodingAgentAccountRow {...rowProps({ account: account({ signedIn: null, notice: { code: 'account_status_unknown' } }), onCheckAgain })} />)
    expect(screen.getByText('settings.codingAgents.couldNotCheckSignIn')).toBeTruthy()
    expect(screen.getByText('settings.codingAgents.notice.accountStatusUnknown')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'settings.codingAgents.checkAgain' }))
    expect(onCheckAgain).toHaveBeenCalledTimes(1)
  })

  it('shows the reason when reading the account failed', () => {
    render(<CodingAgentAccountRow {...rowProps({ account: undefined, accountError: 'codex exited with code 2' })} />)
    expect(screen.getByText('settings.codingAgents.couldNotCheckSignIn')).toBeTruthy()
    expect(screen.getByText('codex exited with code 2')).toBeTruthy()
  })

  it('asks before signing out, and signs out only on confirm', async () => {
    const onSignOut = vi.fn()
    render(<CodingAgentAccountRow {...rowProps({ account: account({ signedIn: true }), onSignOut })} />)
    fireEvent.click(screen.getByRole('button', { name: 'settings.codingAgents.signOut' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('settings.codingAgents.signOutTitle|{"provider":"Codex"}')
    expect(dialog.textContent).toContain('settings.codingAgents.signOutDescription')
    fireEvent.click(screen.getByRole('button', { name: 'common.actions.cancel' }))
    expect(onSignOut).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'settings.codingAgents.signOut' }))
    await screen.findByRole('alertdialog')
    const confirm = screen.getAllByRole('button', { name: 'settings.codingAgents.signOut' }).at(-1)
    if (confirm === undefined) throw new Error('No confirm button')
    fireEvent.click(confirm)
    expect(onSignOut).toHaveBeenCalledTimes(1)
  })
})

describe('CodingAgentSignInFlowPanel', () => {
  const waiting: AgentSignInState = { provider: 'codex', flowId: 'flow-1', phase: 'waiting', url: 'https://auth.openai.com/device' }

  it('tells the user to finish in the browser, with the page link', () => {
    render(<CodingAgentSignInFlowPanel agent={codex} state={waiting} onCancel={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText('settings.codingAgents.finishSigningIn')).toBeTruthy()
    expect(screen.getByText('settings.codingAgents.weOpenedSignInPage|{"provider":"ChatGPT"}')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'settings.codingAgents.openPageAgain' }).getAttribute('href')).toBe('https://auth.openai.com/device')
    expect(screen.getByRole('button', { name: 'settings.codingAgents.copyLink' })).toBeTruthy()
    expect(screen.queryByText('settings.codingAgents.ifPageAsksForCode')).toBeNull()
  })

  it('shows the device code when the provider uses one', () => {
    render(<CodingAgentSignInFlowPanel agent={codex} state={{ ...waiting, userCode: 'K7QF-2MXD' }} onCancel={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText('settings.codingAgents.ifPageAsksForCode')).toBeTruthy()
    expect(screen.getByText('K7QF-2MXD')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'settings.codingAgents.copyCode' })).toBeTruthy()
  })

  it('cancels the flow', () => {
    const onCancel = vi.fn()
    render(<CodingAgentSignInFlowPanel agent={codex} state={waiting} onCancel={onCancel} onRetry={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'common.actions.cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('shows the failure inline with a way to try again', () => {
    const onRetry = vi.fn()
    render(<CodingAgentSignInFlowPanel agent={codex} state={{ ...waiting, phase: 'failed', notice: { code: 'sign_in_timed_out' } }} onCancel={vi.fn()} onRetry={onRetry} />)
    expect(screen.getByRole('alert').textContent).toContain('settings.codingAgents.notice.signInTimedOut')
    fireEvent.click(screen.getByRole('button', { name: 'settings.codingAgents.tryAgain' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('says Copied after a copy, and goes back after a short time or when the text changes', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    try {
      const state = { ...waiting, userCode: 'K7QF-2MXD' }
      const { rerender } = render(<CodingAgentSignInFlowPanel agent={codex} state={state} onCancel={vi.fn()} onRetry={vi.fn()} />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'settings.codingAgents.copyLink' }))
      })
      expect(writeText).toHaveBeenLastCalledWith('https://auth.openai.com/device')
      expect(screen.getByRole('button', { name: 'settings.codingAgents.copied' })).toBeTruthy()
      await act(async () => {
        vi.advanceTimersByTime(5_000)
      })
      expect(screen.queryByRole('button', { name: 'settings.codingAgents.copied' })).toBeNull()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'settings.codingAgents.copyCode' }))
      })
      expect(screen.getByRole('button', { name: 'settings.codingAgents.copied' })).toBeTruthy()
      rerender(<CodingAgentSignInFlowPanel agent={codex} state={{ ...state, userCode: 'NEW-CODE' }} onCancel={vi.fn()} onRetry={vi.fn()} />)
      expect(screen.queryByRole('button', { name: 'settings.codingAgents.copied' })).toBeNull()
      expect(screen.getByRole('button', { name: 'settings.codingAgents.copyCode' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
      Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('renders nothing once the flow has succeeded or been cancelled', () => {
    const { container, rerender } = render(<CodingAgentSignInFlowPanel agent={codex} state={{ ...waiting, phase: 'succeeded' }} onCancel={vi.fn()} onRetry={vi.fn()} />)
    expect(container.textContent).toBe('')
    rerender(<CodingAgentSignInFlowPanel agent={codex} state={{ ...waiting, phase: 'cancelled' }} onCancel={vi.fn()} onRetry={vi.fn()} />)
    expect(container.textContent).toBe('')
  })
})

describe('publishAgentSignInState', () => {
  it('ignores a state older than the one it has for the same flow, and anything after the flow finished', () => {
    expect(publishAgentSignInState({ provider: 'codex', flowId: 'order-1', phase: 'waiting', userCode: 'A' })).toBe(true)
    expect(publishAgentSignInState({ provider: 'codex', flowId: 'order-1', phase: 'starting' })).toBe(false)
    expect(publishAgentSignInState({ provider: 'codex', flowId: 'order-1', phase: 'waiting', userCode: 'B' })).toBe(true)
    expect(publishAgentSignInState({ provider: 'codex', flowId: 'order-1', phase: 'failed' })).toBe(true)
    clearAgentSignInState('codex')
    expect(publishAgentSignInState({ provider: 'codex', flowId: 'order-1', phase: 'waiting' })).toBe(false)
    expect(publishAgentSignInState({ provider: 'codex', flowId: 'order-1', phase: 'failed' })).toBe(false)
    expect(publishAgentSignInState({ provider: 'codex', flowId: 'order-2', phase: 'starting' })).toBe(true)
  })
})

describe('CodingAgentUsageAccessRow', () => {
  it('turns usage access off and on', () => {
    const onChange = vi.fn()
    const { rerender } = render(<CodingAgentUsageAccessRow agent={codex} allowed pending={false} onChange={onChange} />)
    const toggle = screen.getByRole('switch', { name: 'settings.codingAgents.usageAccessFor|{"provider":"Codex"}' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    expect(onChange).toHaveBeenLastCalledWith(false)
    rerender(<CodingAgentUsageAccessRow agent={codex} allowed={false} pending={false} onChange={onChange} />)
    fireEvent.click(screen.getByRole('switch'))
    expect(onChange).toHaveBeenLastCalledWith(true)
  })

  it('says only for OpenCode that its key is read and sent only to opencode.ai', () => {
    const { rerender } = render(<CodingAgentUsageAccessRow agent={opencode} allowed={false} pending={false} onChange={vi.fn()} />)
    expect(screen.getByText(/settings\.codingAgents\.usageAccessOpenCodeKey/)).toBeTruthy()
    rerender(<CodingAgentUsageAccessRow agent={codex} allowed={false} pending={false} onChange={vi.fn()} />)
    expect(screen.queryByText(/settings\.codingAgents\.usageAccessOpenCodeKey/)).toBeNull()
    expect(screen.getByText('settings.codingAgents.usageAccessDescription')).toBeTruthy()
  })
})

describe('CodingAgentProvidersSection accounts', () => {
  const llm = {
    getProviders: vi.fn(),
    saveProvider: vi.fn(),
    local: {
      getSettings: vi.fn(),
      saveSettings: vi.fn(),
      detectBinary: vi.fn(),
      probe: vi.fn(),
      listModels: vi.fn(),
    },
  }
  const accounts = {
    get: vi.fn(),
    startSignIn: vi.fn(),
    cancelSignIn: vi.fn(),
    signOut: vi.fn(),
    onSignInState: vi.fn(),
  }
  const usage = {
    getAccess: vi.fn(),
    setAccess: vi.fn(),
    getSummary: vi.fn(),
    getLimits: vi.fn(),
  }

  const fullApi = { llm, agentAccounts: accounts, agentUsage: usage }

  function renderSection(captureDesktopAnalyticsEvent?: (event: string) => void, client = new QueryClient()) {
    return render(
      <QueryClientProvider client={client}>
        <CodingAgentProvidersSection
          primaryAgent="codex"
          isPrimarySelectionPending={false}
          onSetPrimaryAgent={vi.fn()}
          captureDesktopAnalyticsEvent={captureDesktopAnalyticsEvent}
        />
      </QueryClientProvider>,
    )
  }

  beforeEach(() => {
    llm.local.getSettings.mockResolvedValue({
      claudeCode: { enabled: true, binaryPath: 'claude' },
      codex: { enabled: true, binaryPath: 'codex', codexArgs: [] },
      opencode: { enabled: true, binaryPath: 'opencode', opencodeArgs: [] },
      antigravity: { enabled: true, binaryPath: 'agy' },
    })
    llm.getProviders.mockResolvedValue({})
    llm.local.probe.mockResolvedValue({ status: 'ready', installed: true, version: '1', auth: { status: 'authenticated' } })
    accounts.get.mockImplementation(async (provider: AgentAccount['provider']) => account({ provider }))
    accounts.onSignInState.mockReturnValue(() => {})
    usage.getAccess.mockResolvedValue({ codex: true, claude_code: false, opencode: false, antigravity: false })
    usage.setAccess.mockResolvedValue({ codex: false, claude_code: false, opencode: false, antigravity: false })
  })

  it('leaves the sign-in state to the Account row, and repeats it under Binary path only when there is no Account row', async () => {
    const signedOutProbe = {
      status: 'error',
      errorKind: 'unauthenticated',
      installed: true,
      version: '1',
      auth: { status: 'unauthenticated' },
      message: 'Codex is not authenticated. Run `codex login` and try again.',
    }
    llm.local.getSettings.mockResolvedValue({
      claudeCode: { enabled: true, binaryPath: 'claude' },
      codex: { enabled: true, binaryPath: 'codex', codexArgs: [], lastProbe: signedOutProbe },
      opencode: { enabled: true, binaryPath: 'opencode', opencodeArgs: [] },
      antigravity: { enabled: true, binaryPath: 'agy' },
    })
    accounts.get.mockImplementation(async (provider: AgentAccount['provider']) => account({ provider, signedIn: false }))
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue(fullApi)
    const withAccounts = renderSection()
    await screen.findByPlaceholderText('codex')
    expect((await screen.findAllByText('settings.codingAgents.notSignedIn')).length).toBeGreaterThan(0)
    expect(screen.queryByText(/Codex is not authenticated/)).toBeNull()
    withAccounts.unmount()

    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue({ llm })
    renderSection()
    expect(await screen.findByText(/Codex is not authenticated/)).toBeTruthy()
  })

  it('names the OpenCode provider count once and keeps Copy next to the command', async () => {
    accounts.get.mockImplementation(async (provider: AgentAccount['provider']) => account({ provider, canSignIn: false, canSignOut: false, signedIn: null }))
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue(fullApi)
    renderSection()
    fireEvent.click(await screen.findByRole('button', { name: /OpenCode/ }))
    const command = await screen.findByText('opencode auth login')
    expect(screen.getByText('settings.codingAgents.openCodeSignsInItself')).toBeTruthy()
    expect(within(command.parentElement ?? command).getByRole('button', { name: 'settings.codingAgents.copyCommand' })).toBeTruthy()
  })

  it('hides the Account and Usage access rows when the bridges are missing', async () => {
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue({ llm })
    renderSection()
    await screen.findByPlaceholderText('codex')
    expect(screen.queryByText('settings.codingAgents.usageAccess')).toBeNull()
    expect(screen.queryByText('settings.codingAgents.notSignedIn')).toBeNull()
    expect(screen.getByText('settings.codingAgents.defaultAgent')).toBeTruthy()
  })

  it('signs in through the flow panel and refreshes the account when it succeeds', async () => {
    let emit = (_state: AgentSignInState) => {}
    accounts.onSignInState.mockImplementation((callback: (state: AgentSignInState) => void) => {
      emit = callback
      return () => {}
    })
    accounts.startSignIn.mockResolvedValue({ provider: 'codex', flowId: 'flow-1', phase: 'waiting', url: 'https://auth.openai.com/device', userCode: 'K7QF-2MXD' })
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue(fullApi)
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: 'settings.codingAgents.signIn' }))
    expect(await screen.findByText('K7QF-2MXD')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Codex/ }).textContent).toContain('settings.codingAgents.signingIn')
    const callsBefore = accounts.get.mock.calls.length

    await act(async () => {
      emit({ provider: 'codex', flowId: 'flow-1', phase: 'succeeded' })
    })
    await waitFor(() => {
      expect(screen.queryByText('K7QF-2MXD')).toBeNull()
      expect(accounts.get.mock.calls.length).toBeGreaterThan(callsBefore)
    })
  })

  it('ignores a sign-in event that is not a valid sign-in state', async () => {
    let emit = (_payload: unknown) => {}
    accounts.onSignInState.mockImplementation((callback: (payload: unknown) => void) => {
      emit = callback
      return () => {}
    })
    accounts.startSignIn.mockResolvedValue({ provider: 'codex', flowId: 'flow-unchecked', phase: 'waiting', url: 'https://auth.openai.com/device', userCode: 'Q2WX-8LMN' })
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue(fullApi)
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: 'settings.codingAgents.signIn' }))
    expect(await screen.findByText('Q2WX-8LMN')).toBeTruthy()
    const callsBefore = accounts.get.mock.calls.length

    await act(async () => {
      emit({ provider: 'codex', flowId: 'flow-unchecked', phase: 'succeeded', url: 'http://not-https.example' })
      emit({ provider: 'codex', flowId: 'flow-unchecked', phase: 'hacked' })
      emit('not a state')
    })

    expect(screen.getByText('Q2WX-8LMN')).toBeTruthy()
    expect(accounts.get.mock.calls).toHaveLength(callsBefore)
  })

  it('changes usage access through the bridge', async () => {
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue(fullApi)
    renderSection()
    const toggle = await screen.findByRole('switch', { name: /settings\.codingAgents\.usageAccessFor/ })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(usage.setAccess).toHaveBeenCalledWith('codex', false)
      expect(screen.getByRole('switch', { name: /settings\.codingAgents\.usageAccessFor/ }).getAttribute('aria-checked')).toBe('false')
    })
  })

  it('keeps the newer sign-in state when the start reply arrives late, and finishes the flow once', async () => {
    let emit = (_state: AgentSignInState) => {}
    accounts.onSignInState.mockImplementation((callback: (state: AgentSignInState) => void) => {
      emit = callback
      return () => {}
    })
    let resolveStart = (_state: AgentSignInState) => {}
    accounts.startSignIn.mockImplementation(() => new Promise<AgentSignInState>((resolve) => {
      resolveStart = resolve
    }))
    const capture = vi.fn()
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue(fullApi)
    renderSection(capture)

    fireEvent.click(await screen.findByRole('button', { name: 'settings.codingAgents.signIn' }))
    const waiting: AgentSignInState = { provider: 'codex', flowId: 'flow-late', phase: 'waiting', url: 'https://auth.openai.com/device', userCode: 'LATE-CODE' }
    await act(async () => {
      emit({ provider: 'codex', flowId: 'flow-late', phase: 'starting' })
      emit(waiting)
    })
    await act(async () => {
      resolveStart({ provider: 'codex', flowId: 'flow-late', phase: 'starting' })
    })
    expect(screen.getByText('LATE-CODE')).toBeTruthy()

    await act(async () => {
      emit({ provider: 'codex', flowId: 'flow-late', phase: 'succeeded' })
      emit({ provider: 'codex', flowId: 'flow-late', phase: 'succeeded' })
      emit(waiting)
    })
    expect(screen.queryByText('LATE-CODE')).toBeNull()
    expect(capture.mock.calls.filter(([event]) => event === 'desktop_coding_agent_signed_in')).toHaveLength(1)
  })

  it('keeps one sign-in listener while the settings are edited', async () => {
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue(fullApi)
    renderSection()
    const binary = await screen.findByPlaceholderText('codex')
    const subscriptions = accounts.onSignInState.mock.calls.length
    fireEvent.change(binary, { target: { value: '/usr/local/bin/codex' } })
    fireEvent.change(binary, { target: { value: '/opt/codex' } })
    expect(accounts.onSignInState.mock.calls).toHaveLength(subscriptions)
  })

  it('tells the user when sign-out failed and they are still signed in', async () => {
    accounts.get.mockImplementation(async (provider: AgentAccount['provider']) => account({ provider, signedIn: true }))
    accounts.signOut.mockResolvedValue(account({ signedIn: true, notice: { code: 'sign_out_failed' } }))
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue(fullApi)
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: 'settings.codingAgents.signOut' }))
    await screen.findByRole('alertdialog')
    const confirm = screen.getAllByRole('button', { name: 'settings.codingAgents.signOut' }).at(-1)
    if (confirm === undefined) throw new Error('No confirm button')
    fireEvent.click(confirm)
    await waitFor(() => {
      expect(getToastSnapshot().toasts.some((toast) =>
        toast.title === 'settings.codingAgents.notice.signOutFailed' &&
        toast.description === 'settings.codingAgents.notice.signOutFailedStillSignedIn|{"provider":"Codex"}')).toBe(true)
    })
  })

  it('refreshes the Usage page after usage access changes', async () => {
    const client = new QueryClient()
    const usageKey = ['bitsentry-ce', 'agent-usage', 'summary']
    client.setQueryData(usageKey, { cached: true })
    vi.spyOn(desktopApiModule, 'getDesktopApi').mockReturnValue(fullApi)
    renderSection(undefined, client)
    fireEvent.click(await screen.findByRole('switch', { name: /settings\.codingAgents\.usageAccessFor/ }))
    await waitFor(() => {
      expect(client.getQueryState(usageKey)?.isInvalidated).toBe(true)
    })
  })
})
