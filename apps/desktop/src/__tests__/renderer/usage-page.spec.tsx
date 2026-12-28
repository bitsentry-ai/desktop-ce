// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccountsApi, AgentProviderKey, AgentUsageAccess, AgentUsageApi } from '@bitsentry-ce/core/features/agent-usage'
import { TooltipProvider } from '@bitsentry-ce/components/ui/tooltip'
import { limitsReport, usageBucket, usageSource, usageSummary } from '../helpers/agentUsageFixtures'
import { spyOnEnglishTranslation } from '../helpers/spyOnEnglishTranslation'

spyOnEnglishTranslation('usage', 'common', 'navigation')

import { UsageContent } from '@bitsentry-ce/components/usage/UsageContent'

const DATA = usageSummary({
  buckets: [usageBucket({ start: '2026-12-10T00:00:00.000Z', provider: 'codex', model: 'gpt-6.2-sol', costUsd: 1214.45 })],
  sources: [usageSource('codex', { sessions: 603 })],
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-14T15:30:00.000Z'))
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('Usage page, first run', () => {
  it('reads no session history before the user turns access on, and then only turns it on for installed agents', async () => {
    let access: AgentUsageAccess = { claude_code: false, codex: false, opencode: false, antigravity: false }
    const reads: string[] = []
    const usage: AgentUsageApi = {
      getAccess: async () => access,
      setAccess: async (provider, allowed) => {
        access = { ...access, [provider]: allowed }
        return access
      },
      getSummary: async () => {
        reads.push('summary')
        return DATA
      },
      getLimits: async () => {
        reads.push('limits')
        return limitsReport([])
      },
    }
    const installed: AgentProviderKey[] = ['claude_code', 'codex']
    const accounts: AgentAccountsApi = {
      get: async (provider) => ({ provider, installed: installed.includes(provider), version: null, signedIn: null, canSignIn: false, canSignOut: false }),
      startSignIn: vi.fn(),
      cancelSignIn: vi.fn(),
      signOut: vi.fn(),
      onSignInState: () => () => undefined,
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <MemoryRouter initialEntries={['/usage']}>
            <UsageContent usage={usage} accounts={accounts} timeZone="UTC" />
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>,
    )
    const button = await screen.findByRole('button', { name: 'Turn on for installed agents' })
    await waitFor(() => { expect(button.hasAttribute('disabled')).toBe(false) })
    expect(reads).toEqual([])
    expect(screen.queryByTestId('usage-headline')).toBeNull()

    fireEvent.click(button)

    expect(await screen.findByTestId('usage-headline')).toBeTruthy()
    expect(access).toEqual({ claude_code: true, codex: true, opencode: false, antigravity: false })
  })
})
