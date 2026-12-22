// @vitest-environment jsdom

import { getSharedI18nInstance } from '@bitsentry-ce/i18n'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentLimitsReport, AgentUsageAccess, AgentUsageApi } from '@bitsentry-ce/core/features/agent-usage'
import { TooltipProvider } from '@bitsentry-ce/components/ui/tooltip'
import { limitsReport, spyOnUsageTranslation, usageSummary } from '../helpers/agentUsageFixtures'

spyOnUsageTranslation()

import { SidebarUsageBar } from '@bitsentry-ce/components/usage/SidebarUsageBar'
import { UsageContent } from '@bitsentry-ce/components/usage/UsageContent'

const ALL_ON: AgentUsageAccess = { claude_code: true, codex: true, opencode: true, antigravity: true }
const ALL_OFF: AgentUsageAccess = { claude_code: false, codex: false, opencode: false, antigravity: false }
const CHECKED_AT = '2026-12-14T15:28:00.000Z'

const REPORT = limitsReport([
  {
    provider: 'claude_code',
    checkedAt: CHECKED_AT,
    windows: [{ id: 'fable', kind: 'weekly', scope: 'Fable', usedPercent: 63, resetsAt: null, windowMinutes: 10080 }],
  },
  {
    provider: 'codex',
    checkedAt: CHECKED_AT,
    windows: [
      { id: 'primary', kind: 'session', usedPercent: 71, resetsAt: null, windowMinutes: 300 },
      { id: 'secondary', kind: 'weekly', usedPercent: 17, resetsAt: null, windowMinutes: null },
    ],
  },
])

function fakeUsage(access: AgentUsageAccess, limits: () => Promise<AgentLimitsReport>): AgentUsageApi {
  return {
    getAccess: vi.fn(() => Promise.resolve(access)),
    setAccess: vi.fn(() => Promise.resolve(access)),
    getSummary: vi.fn(() => Promise.resolve(usageSummary())),
    getLimits: vi.fn(limits),
  }
}

function tree(client: QueryClient, usage: AgentUsageApi, withPage: boolean) {
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/usage?view=limits']}>
          <SidebarUsageBar usage={usage} />
          {withPage && <UsageContent usage={usage} accounts={undefined} timeZone="UTC" />}
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>
  )
}

function renderBar(usage: AgentUsageApi) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(tree(client, usage, false))
  return { openPage: () => view.rerender(tree(client, usage, true)) }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-14T15:30:00.000Z'))
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('Sidebar usage bar', () => {
  it('shows the word Usage and asks for no limits while usage access is off', async () => {
    const usage = fakeUsage(ALL_OFF, () => Promise.resolve(REPORT))
    renderBar(usage)
    await waitFor(() => expect(usage.getAccess).toHaveBeenCalled())
    const link = screen.getByRole('link', { name: 'Usage' })
    expect(link.getAttribute('href')).toBe('/usage')
    expect(screen.queryByTestId('sidebar-usage-fill')).toBeNull()
    expect(usage.getLimits).not.toHaveBeenCalled()
  })

  it('shows what is left of the window closest to its cap and names the agent and the window', async () => {
    const usage = fakeUsage(ALL_ON, () => Promise.resolve(REPORT))
    renderBar(usage)
    const link = await screen.findByRole('link', { name: 'Usage: 29% of the Codex limit left (Session · 5 hours)' })
    expect(link.textContent).toContain('29%')
    expect(link.getAttribute('title')).toBe('Usage: 29% of the Codex limit left (Session · 5 hours)')
    expect(getSharedI18nInstance().exists('usage.sidebar.limit')).toBe(true)
    expect(link.getAttribute('data-near-cap')).toBe('false')
    expect(screen.getByTestId('sidebar-usage-fill').style.width).toBe('29%')
    expect(usage.getLimits).toHaveBeenCalledWith({ refresh: false })
  })

  it('gives a tie to the agent that comes first', async () => {
    const tie = limitsReport([
      { provider: 'codex', checkedAt: CHECKED_AT, windows: [{ id: 'primary', kind: 'weekly', usedPercent: 50, resetsAt: null, windowMinutes: null }] },
      { provider: 'claude_code', checkedAt: CHECKED_AT, windows: [{ id: 'fable', kind: 'weekly', usedPercent: 50, resetsAt: null, windowMinutes: null }] },
    ])
    renderBar(fakeUsage(ALL_ON, () => Promise.resolve(tie)))
    expect(await screen.findByRole('link', { name: 'Usage: 50% of the Claude Code limit left (Weekly)' })).toBeTruthy()
  })

  it('marks a window near its cap', async () => {
    const near = limitsReport([
      { provider: 'codex', checkedAt: CHECKED_AT, windows: [{ id: 'primary', kind: 'weekly', usedPercent: 96, resetsAt: null, windowMinutes: null }] },
    ])
    renderBar(fakeUsage(ALL_ON, () => Promise.resolve(near)))
    const link = await screen.findByRole('link', { name: 'Usage: 4% of the Codex limit left (Weekly)' })
    expect(link.getAttribute('data-near-cap')).toBe('true')
    expect(screen.getByTestId('sidebar-usage-fill').className).toContain('bg-destructive')
  })

  it('shows the plain Usage link when the limits read fails', async () => {
    const usage = fakeUsage(ALL_ON, () => Promise.reject(new Error('codex did not answer')))
    renderBar(usage)
    await waitFor(() => expect(usage.getLimits).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('link', { name: 'Usage' })).toBeTruthy())
    expect(screen.queryByTestId('sidebar-usage-fill')).toBeNull()
  })

  it('shares one limits request with the Usage page', async () => {
    const usage = fakeUsage(ALL_ON, () => Promise.resolve(REPORT))
    const { openPage } = renderBar(usage)
    expect(await screen.findByRole('link', { name: 'Usage: 29% of the Codex limit left (Session · 5 hours)' })).toBeTruthy()
    openPage()
    expect(await screen.findByTestId('usage-limits-codex')).toBeTruthy()
    expect(usage.getLimits).toHaveBeenCalledTimes(1)
  })
})
