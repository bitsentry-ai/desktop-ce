// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentAccountsApi,
  AgentLimitsReport,
  AgentProviderKey,
  AgentUsageAccess,
  AgentUsageApi,
  AgentUsageSummary,
} from '@bitsentry-ce/core/features/agent-usage'
import { TooltipProvider } from '@bitsentry-ce/components/ui/tooltip'
import { limitsReport, spyOnUsageTranslation, usageBucket, usageSource, usageSummary } from '../helpers/agentUsageFixtures'

spyOnUsageTranslation()

import { UsageContent } from '@bitsentry-ce/components/usage/UsageContent'

const ALL_ON: AgentUsageAccess = { claude_code: true, codex: true, opencode: true, antigravity: true }
const ALL_OFF: AgentUsageAccess = { claude_code: false, codex: false, opencode: false, antigravity: false }

const DATA = usageSummary({
  buckets: [
    usageBucket({
      start: '2026-12-09T00:00:00.000Z',
      provider: 'claude_code',
      model: 'claude-fable-5-2',
      tokens: { uncachedInput: 1000, cachedInput: 9000, cacheWrite: 0, output: 500 },
      costUsd: 4724.8,
      costByType: { input: 1000, cacheRead: 2000, cacheWrite: 1000, output: 724.8 },
    }),
    usageBucket({
      start: '2026-12-10T00:00:00.000Z',
      provider: 'codex',
      model: 'gpt-6.2-sol',
      tokens: { uncachedInput: 500, cachedInput: 0, cacheWrite: 0, output: 500 },
      costUsd: 1214.45,
      costByType: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 214.45 },
    }),
    usageBucket({
      start: '2026-12-10T00:00:00.000Z',
      provider: 'opencode',
      model: 'kimi-k3.1-pro',
      tokens: { uncachedInput: 20000, cachedInput: 0, cacheWrite: 0, output: 0 },
      costSource: 'unpriced',
    }),
  ],
  sources: [
    usageSource('claude_code', { sessions: 634 }),
    usageSource('codex', { sessions: 603, status: 'partial', notice: { code: 'usage_files_skipped', count: 2 } }),
    usageSource('opencode', { sessions: 980 }),
    usageSource('antigravity', { status: 'not_allowed' }),
  ],
  prices: {
    source: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
    generatedAt: '2026-12-14T00:00:00.000Z',
    unpricedModels: ['kimi-k3.1-pro'],
  },
})

interface FakeOptions {
  access?: AgentUsageAccess
  summary?: () => Promise<AgentUsageSummary>
  limits?: (input: { refresh: boolean }) => Promise<AgentLimitsReport>
  installed?: AgentProviderKey[]
}

function fakeApis(options: FakeOptions = {}) {
  let access = { ...(options.access ?? ALL_ON) }
  const usage: AgentUsageApi = {
    getAccess: vi.fn(() => Promise.resolve(access)),
    setAccess: vi.fn((provider: AgentProviderKey, allowed: boolean) => {
      access = { ...access, [provider]: allowed }
      return Promise.resolve(access)
    }),
    getSummary: vi.fn(options.summary ?? (() => Promise.resolve(DATA))),
    getLimits: vi.fn(options.limits ?? (() => Promise.resolve(limitsReport([])))),
  }
  const installed = new Set(options.installed ?? ['claude_code', 'codex', 'opencode', 'antigravity'])
  const accounts: AgentAccountsApi = {
    get: vi.fn((provider: AgentProviderKey) =>
      Promise.resolve({ provider, installed: installed.has(provider), version: null, signedIn: null, canSignIn: false, canSignOut: false }),
    ),
    startSignIn: vi.fn(),
    cancelSignIn: vi.fn(),
    signOut: vi.fn(),
    onSignInState: vi.fn(() => () => undefined),
  }
  return { usage, accounts }
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{location.search}</output>
}

function renderPage(
  apis: ReturnType<typeof fakeApis> | { usage: undefined; accounts: undefined },
  url = '/usage',
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[url]}>
          <UsageContent usage={apis.usage} accounts={apis.accounts} timeZone="UTC" />
          <LocationProbe />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-14T15:30:00.000Z'))
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('Usage page, Cost and Tokens', () => {
  it('shows skeletons while reading, then the total, agents, chart and table', async () => {
    const apis = fakeApis()
    renderPage(apis, '/usage?view=cost&range=7d')
    expect(screen.getByTestId('usage-skeleton')).toBeTruthy()
    expect(await screen.findByTestId('usage-headline')).toBeTruthy()
    expect(screen.getByTestId('usage-headline').textContent).toBe('$5,939.25')
    expect(apis.usage.getSummary).toHaveBeenCalledWith({ range: '7d', timeZone: 'UTC' })
    expect(screen.getByText('2,217 sessions · estimate at API prices')).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Cost per day by coding agent, last 7 days' })).toBeTruthy()
    expect(screen.getAllByTestId('usage-chart-column')).toHaveLength(7)
    const claude = screen.getByTestId('usage-agent-claude_code')
    expect(claude.textContent).toContain('$4,724.80')
    expect(claude.textContent).toContain('79.6% · 634 sessions · 10.5K tokens')
  })

  it('says an agent that only ran unpriced models is not priced, never $0.00 or 0.0%', async () => {
    renderPage(fakeApis())
    const opencode = await screen.findByTestId('usage-agent-opencode')
    expect(opencode.textContent).toContain('not priced')
    expect(opencode.textContent).not.toContain('$0.00')
    expect(opencode.textContent).not.toContain('0.0%')
  })

  it('says the headline and a day are not priced when nothing in them had a price', async () => {
    const unpricedOnly = usageSummary({
      buckets: [
        usageBucket({
          start: '2026-12-10T00:00:00.000Z',
          provider: 'opencode',
          model: 'kimi-k3.1-pro',
          tokens: { uncachedInput: 20000, cachedInput: 0, cacheWrite: 0, output: 0 },
          costSource: 'unpriced',
        }),
      ],
      prices: { ...DATA.prices, unpricedModels: ['kimi-k3.1-pro'] },
    })
    renderPage(fakeApis({ summary: () => Promise.resolve(unpricedOnly) }))
    expect((await screen.findByTestId('usage-headline')).textContent).toBe('not priced')
    fireEvent.click(screen.getByRole('radio', { name: 'Day' }))
    const rows = within(screen.getByTestId('usage-day-table')).getAllByRole('row')
    const row = (day: string) => rows.find((candidate) => candidate.textContent?.startsWith(day))
    expect(row('Dec 10')?.textContent).toContain('not priced')
    expect(row('Dec 9')?.textContent).toContain('$0.00')
  })

  it('counts unpriced models in the footnote from the price report', async () => {
    const summary = usageSummary({
      buckets: DATA.buckets,
      sources: DATA.sources,
      prices: { ...DATA.prices, unpricedModels: ['kimi-k3.1-pro', 'local-llama'] },
    })
    renderPage(fakeApis({ summary: () => Promise.resolve(summary) }))
    expect((await screen.findByTestId('usage-footnote')).textContent).toContain(
      '2 models have no listed price and are left out of the cost.',
    )
  })

  it('names the agent of each model in words, not only by colour', async () => {
    renderPage(fakeApis())
    const table = await screen.findByTestId('usage-model-table')
    expect(within(table).getByText('kimi-k3.1-pro').closest('tr')?.textContent).toContain('OpenCode')
    expect(within(table).getByText('gpt-6.2-sol').closest('tr')?.textContent).toContain('Codex')
  })

  it("shows a source's own notice when it has no usage in range", async () => {
    const summary = usageSummary({
      buckets: DATA.buckets,
      sources: [
        usageSource('claude_code', { sessions: 634 }),
        usageSource('codex', { sessions: 603 }),
        usageSource('opencode', { sessions: 980 }),
        usageSource('antigravity', { status: 'not_found', notice: { code: 'usage_history_not_found' } }),
      ],
    })
    renderPage(fakeApis({ summary: () => Promise.resolve(summary) }))
    const antigravity = await screen.findByTestId('usage-agent-antigravity')
    expect(antigravity.textContent).toContain('No usage history was found on this computer.')
    expect(antigravity.textContent).not.toContain('No usage data')
    expect(within(antigravity).queryByRole('button', { name: 'Turn on' })).toBeNull()
  })

  it('shows a partial read warning for an agent with no usage in range', async () => {
    const summary = usageSummary({
      buckets: DATA.buckets.filter((bucket) => bucket.provider !== 'codex'),
      sources: [
        usageSource('claude_code', { sessions: 634 }),
        usageSource('codex', { status: 'partial', notice: { code: 'usage_files_skipped', count: 3 } }),
        usageSource('opencode', { sessions: 980 }),
        usageSource('antigravity', { status: 'not_allowed', notice: { code: 'usage_not_allowed' } }),
      ],
    })
    renderPage(fakeApis({ summary: () => Promise.resolve(summary) }))
    const codex = await screen.findByTestId('usage-agent-codex')
    expect(codex.textContent).toContain('3 history files could not be read and were skipped.')
    expect(within(screen.getByTestId('usage-agent-antigravity')).getByRole('button', { name: 'Turn on' })).toBeTruthy()
  })

  it('moves through a segmented control with the arrow keys, Home and End, with one tab stop', async () => {
    renderPage(fakeApis(), '/usage?view=cost&range=7d')
    await screen.findByTestId('usage-headline')
    const views = within(screen.getByRole('radiogroup', { name: 'View' })).getAllByRole('radio')
    expect(views.map((radio) => radio.getAttribute('tabindex'))).toEqual(['0', '-1', '-1'])

    views[0]?.focus()
    fireEvent.keyDown(views[0] as Element, { key: 'ArrowRight' })
    expect(screen.getByTestId('location').textContent).toBe('?view=tokens&range=7d')
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Tokens' }))

    fireEvent.keyDown(document.activeElement as Element, { key: 'End' })
    expect(screen.getByTestId('location').textContent).toBe('?view=limits&range=7d')

    fireEvent.keyDown(document.activeElement as Element, { key: 'Home' })
    expect(screen.getByTestId('location').textContent).toBe('?view=cost&range=7d')

    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowLeft' })
    expect(screen.getByTestId('location').textContent).toBe('?view=limits&range=7d')
    expect(screen.getByRole('radio', { name: 'Limits' }).getAttribute('tabindex')).toBe('0')
  })

  it('marks an unpriced model as not priced, never $0.00, and says so under the table', async () => {
    renderPage(fakeApis())
    const table = await screen.findByTestId('usage-model-table')
    const row = within(table).getByText('kimi-k3.1-pro').closest('tr')
    expect(row?.textContent).toContain('no price')
    expect(row?.textContent).toContain('not priced')
    expect(row?.textContent).toContain('n/a')
    expect(row?.textContent).not.toContain('$0.00')
    expect(screen.getByTestId('usage-footnote').textContent).toContain(
      'Prices from the LiteLLM price list, Dec 14, 2026. 1 model has no listed price and is left out of the cost.',
    )
  })

  it('shows why an agent has no data and turns its access on', async () => {
    const apis = fakeApis()
    renderPage(apis)
    const antigravity = await screen.findByTestId('usage-agent-antigravity')
    expect(antigravity.textContent).toContain('Usage access is off')
    fireEvent.click(within(antigravity).getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(apis.usage.setAccess).toHaveBeenCalledWith('antigravity', true))
  })

  it('shows a partial source message under that agent', async () => {
    renderPage(fakeApis())
    const codex = await screen.findByTestId('usage-agent-codex')
    expect(codex.textContent).toContain('2 history files could not be read and were skipped.')
  })

  it('shows token totals in the Tokens view and switches the breakdown to days', async () => {
    renderPage(fakeApis(), '/usage?view=tokens&range=7d')
    expect((await screen.findByTestId('usage-headline')).textContent).toBe('31.5K')
    expect(screen.getByText('Tokens per day')).toBeTruthy()
    expect(screen.queryByTestId('usage-footnote')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'Day' }))
    const rows = within(screen.getByTestId('usage-day-table')).getAllByRole('row')
    expect(rows).toHaveLength(8)
    expect(rows[1]?.textContent).toContain('21K')
  })

  it('says when the range has no usage', async () => {
    renderPage(fakeApis({ summary: () => Promise.resolve(usageSummary()) }))
    expect(await screen.findByText('No usage in this range.')).toBeTruthy()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('says what failed and reads again on Try again', async () => {
    const summary = vi.fn<() => Promise<AgentUsageSummary>>()
    summary.mockRejectedValueOnce(new Error('The Codex history folder could not be opened.')).mockResolvedValue(DATA)
    const apis = fakeApis({ summary })
    renderPage(apis)
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not read usage. The Codex history folder could not be opened.',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByTestId('usage-headline')).toBeTruthy()
  })

  it('keeps the view and range in the URL', async () => {
    renderPage(fakeApis())
    await screen.findByTestId('usage-headline')
    fireEvent.click(screen.getByRole('radio', { name: '90 days' }))
    expect(screen.getByTestId('location').textContent).toBe('?view=cost&range=90d')
    fireEvent.click(screen.getByRole('radio', { name: 'Tokens' }))
    expect(screen.getByTestId('location').textContent).toBe('?view=tokens&range=90d')
    await waitFor(() => expect(screen.getByRole('radio', { name: '90 days' }).getAttribute('aria-checked')).toBe('true'))
  })
})

describe('Usage page, first run', () => {
  it('asks to turn on access instead of showing empty charts, for installed agents only', async () => {
    const apis = fakeApis({ access: ALL_OFF, installed: ['claude_code', 'codex'] })
    renderPage(apis)
    expect(await screen.findByText('Usage is off')).toBeTruthy()
    expect(
      screen.getByText(
        "BitSentry reads each agent's session history on this computer to show tokens and cost. Limits come from the agent's own provider, asked through its CLI. Nothing is sent to BitSentry.",
      ),
    ).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Choose per agent in Settings' }).getAttribute('href')).toBe(
      '/app-settings#coding-agents',
    )
    expect(screen.queryByText('For OpenCode Go limits, the app reads your OpenCode key on this computer and sends it only to opencode.ai.')).toBeNull()
    expect(apis.usage.getSummary).not.toHaveBeenCalled()
    const button = screen.getByRole('button', { name: 'Turn on for installed agents' })
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(apis.usage.setAccess).toHaveBeenCalledTimes(2))
    expect(apis.usage.setAccess).toHaveBeenCalledWith('claude_code', true)
    expect(apis.usage.setAccess).toHaveBeenCalledWith('codex', true)
    expect(await screen.findByTestId('usage-headline')).toBeTruthy()
  })

  it('says the OpenCode key goes only to opencode.ai when OpenCode is among the agents', async () => {
    renderPage(fakeApis({ access: ALL_OFF, installed: ['codex', 'opencode'] }))
    expect(await screen.findByText('For OpenCode Go limits, the app reads your OpenCode key on this computer and sends it only to opencode.ai.')).toBeTruthy()
  })

  it('says what failed when turning on fails, without claiming nothing was read', async () => {
    const apis = fakeApis({ access: ALL_OFF, installed: ['claude_code', 'codex'] })
    vi.mocked(apis.usage.setAccess).mockImplementation((provider: AgentProviderKey) => {
      if (provider === 'codex') return Promise.reject(new Error('The settings file is read-only.'))
      return Promise.resolve({ ...ALL_OFF, [provider]: true })
    })
    renderPage(apis)
    const button = await screen.findByRole('button', { name: 'Turn on for installed agents' })
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false))
    fireEvent.click(button)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).not.toContain('Nothing was read')
    expect(alert.textContent).toContain('The settings file is read-only.')
  })

  it('tells Settings to read usage access again after turning an agent on', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const settingsKey = ['bitsentry-ce', 'coding-agent-usage-access']
    client.setQueryData(settingsKey, ALL_OFF)
    const apis = fakeApis({ access: ALL_OFF, installed: ['claude_code'] })
    renderPage(apis, '/usage', client)
    const button = await screen.findByRole('button', { name: 'Turn on for installed agents' })
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(client.getQueryState(settingsKey)?.isInvalidated).toBe(true))
  })

  it('renders a plain message when this build has no usage API', () => {
    renderPage({ usage: undefined, accounts: undefined })
    expect(screen.getByText('Usage is not available in this version of the app.')).toBeTruthy()
  })
})

describe('Usage page, Limits', () => {
  const report = limitsReport([
    {
      provider: 'codex',
      checkedAt: '2026-12-14T15:28:00.000Z',
      plan: 'ChatGPT Plus',
      windows: [
        { id: 'primary', kind: 'session', usedPercent: 96, resetsAt: '2026-12-14T19:40:00.000Z', windowMinutes: 300 },
        { id: 'secondary', kind: 'weekly', usedPercent: 17, resetsAt: null, windowMinutes: null },
      ],
    },
    {
      provider: 'claude_code',
      checkedAt: '2026-12-14T15:28:00.000Z',
      windows: [{ id: 'fable', kind: 'weekly', scope: 'Fable', usedPercent: 63, resetsAt: '2026-12-16T07:30:00.000Z', windowMinutes: 10080 }],
    },
    {
      provider: 'opencode',
      checkedAt: '2026-12-14T15:28:00.000Z',
      windows: [],
      unavailable: { reason: 'not_supported', notice: { code: 'limits_not_supported' } },
    },
    {
      provider: 'antigravity',
      checkedAt: '2026-12-14T15:28:00.000Z',
      windows: [],
      unavailable: { reason: 'not_installed', notice: { code: 'limits_not_installed' } },
    },
  ])

  it('shows each window with its meter, reset time and a warning near the cap', async () => {
    const apis = fakeApis({ limits: () => Promise.resolve(report) })
    renderPage(apis, '/usage?view=limits')
    const codex = await screen.findByTestId('usage-limits-codex')
    expect(apis.usage.getLimits).toHaveBeenCalledWith({ refresh: false })
    expect(within(codex).getByText('ChatGPT Plus')).toBeTruthy()
    const [session, weekly] = within(codex).getAllByTestId('usage-limit-window')
    expect(session?.textContent).toContain('Session · 5 hours')
    expect(session?.textContent).toContain('4% left')
    expect(within(session as HTMLElement).getByRole('meter').getAttribute('aria-valuenow')).toBe('4')
    expect(session?.textContent).toContain('Almost used up')
    expect(session?.textContent).toContain('Resets in 4h 10m')
    expect(session?.getAttribute('data-near-cap')).toBe('true')
    expect(within(session as HTMLElement).getByTestId('usage-limit-tick')).toBeTruthy()
    expect(weekly?.textContent).toContain('Weekly')
    expect(weekly?.textContent).not.toContain('Almost used up')
    expect(within(weekly as HTMLElement).queryByTestId('usage-limit-tick')).toBeNull()
    expect(screen.getByTestId('usage-limits-claude_code').textContent).toContain('Weekly · Fable')
    expect(screen.queryByRole('radio', { name: '30 days' })).toBeNull()
    expect(screen.getByText('Checked 2 minutes ago')).toBeTruthy()
  })

  it('says in words why an agent has no limits', async () => {
    renderPage(fakeApis({ limits: () => Promise.resolve(report) }), '/usage?view=limits')
    expect((await screen.findByTestId('usage-limits-opencode')).textContent).toContain(
      'Limits are not available for OpenCode.',
    )
    expect(screen.getByTestId('usage-limits-antigravity').textContent).toContain('Not installed.')
  })

  it('says that no OpenCode key with a Go plan was found, in place of the general line', async () => {
    const other = limitsReport([
      { provider: 'opencode', checkedAt: report.checkedAt, windows: [], unavailable: { reason: 'not_supported', notice: { code: 'limits_opencode_go_unavailable' } } },
    ])
    renderPage(fakeApis({ limits: () => Promise.resolve(other) }), '/usage?view=limits')
    const openCode = await screen.findByTestId('usage-limits-opencode')
    expect(openCode.textContent).toContain('No OpenCode key with a Go plan was found on this computer.')
    expect(openCode.textContent).not.toContain('Limits are not available')
  })

  it('tells the user about the OpenCode key next to each Turn on button for OpenCode, and for no other agent', async () => {
    const KEY_SENTENCE = 'For OpenCode Go limits, the app reads your OpenCode key on this computer and sends it only to opencode.ai.'
    const summary = usageSummary({
      buckets: DATA.buckets.filter((bucket) => bucket.provider === 'claude_code'),
      sources: [
        usageSource('claude_code', { sessions: 634 }),
        usageSource('codex', { status: 'not_allowed', notice: { code: 'usage_not_allowed' } }),
        usageSource('opencode', { status: 'not_allowed', notice: { code: 'usage_not_allowed' } }),
      ],
    })
    const limits = limitsReport([
      { provider: 'codex', checkedAt: report.checkedAt, windows: [], unavailable: { reason: 'not_allowed', notice: { code: 'limits_not_allowed' } } },
      { provider: 'opencode', checkedAt: report.checkedAt, windows: [], unavailable: { reason: 'not_allowed', notice: { code: 'limits_not_allowed' } } },
    ])
    const apis = fakeApis({ summary: () => Promise.resolve(summary), limits: () => Promise.resolve(limits) })

    const spend = renderPage(apis)
    expect((await screen.findByTestId('usage-agent-opencode')).textContent).toContain(KEY_SENTENCE)
    expect(screen.getByTestId('usage-agent-codex').textContent).not.toContain(KEY_SENTENCE)
    spend.unmount()

    renderPage(apis, '/usage?view=limits')
    expect((await screen.findByTestId('usage-limits-opencode')).textContent).toContain(KEY_SENTENCE)
    expect(screen.getByTestId('usage-limits-codex').textContent).not.toContain(KEY_SENTENCE)
  })

  it('names the agent when limits are not supported, and offers Turn on when access is off', async () => {
    const other = limitsReport([
      { provider: 'antigravity', checkedAt: report.checkedAt, windows: [], unavailable: { reason: 'not_supported', notice: { code: 'limits_not_supported' } } },
      { provider: 'codex', checkedAt: report.checkedAt, windows: [], unavailable: { reason: 'not_allowed', notice: { code: 'limits_not_allowed' } } },
      { provider: 'claude_code', checkedAt: report.checkedAt, windows: [], unavailable: { reason: 'failed', notice: { code: 'limits_read_failed' } } },
    ])
    const apis = fakeApis({ limits: () => Promise.resolve(other) })
    renderPage(apis, '/usage?view=limits')
    expect((await screen.findByTestId('usage-limits-antigravity')).textContent).toContain('Limits are not available for Antigravity.')
    const codex = screen.getByTestId('usage-limits-codex')
    expect(codex.textContent).toContain('Usage access is off.')
    fireEvent.click(within(codex).getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(apis.usage.setAccess).toHaveBeenCalledWith('codex', true))
    const claude = screen.getByTestId('usage-limits-claude_code')
    expect(claude.textContent).toContain('Could not check the limits.')
    fireEvent.click(within(claude).getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(apis.usage.getLimits).toHaveBeenCalledWith({ refresh: true }))
  })

  it('warns when a limit reads 10% left, even at 89.6% used', async () => {
    const nearly = limitsReport([
      {
        provider: 'codex',
        checkedAt: '2026-12-14T15:28:00.000Z',
        windows: [{ id: 'primary', kind: 'weekly', usedPercent: 89.6, resetsAt: null, windowMinutes: null }],
      },
    ])
    renderPage(fakeApis({ limits: () => Promise.resolve(nearly) }), '/usage?view=limits')
    const [window] = within(await screen.findByTestId('usage-limits-codex')).getAllByTestId('usage-limit-window')
    expect(window?.textContent).toContain('10% left')
    expect(window?.textContent).toContain('Almost used up')
  })

  it('says it checked just now within the first minute', async () => {
    const fresh = limitsReport([])
    fresh.checkedAt = '2026-12-14T15:29:30.000Z'
    renderPage(fakeApis({ limits: () => Promise.resolve(fresh) }), '/usage?view=limits')
    expect(await screen.findByText('Checked just now')).toBeTruthy()
  })

  it('clears a failed Check again when the engineer leaves Limits and comes back', async () => {
    const limits = vi.fn((input: { refresh: boolean }) => {
      if (input.refresh) return Promise.reject(new Error('Codex did not answer.'))
      return Promise.resolve(report)
    })
    renderPage(fakeApis({ limits }), '/usage?view=limits')
    await screen.findByTestId('usage-limits-codex')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Codex did not answer.')

    fireEvent.click(screen.getByRole('radio', { name: 'Cost' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Limits' }))

    await screen.findByTestId('usage-limits-codex')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('clears a failed Check again once an agent is turned on and limits load again', async () => {
    const withAccessOff = limitsReport([
      { provider: 'codex', checkedAt: report.checkedAt, windows: [], unavailable: { reason: 'not_allowed', notice: { code: 'limits_not_allowed' } } },
    ])
    const limits = vi.fn((input: { refresh: boolean }) => {
      if (input.refresh) return Promise.reject(new Error('Codex did not answer.'))
      return Promise.resolve(withAccessOff)
    })
    renderPage(fakeApis({ limits }), '/usage?view=limits')
    const codex = await screen.findByTestId('usage-limits-codex')
    fireEvent.click(screen.getAllByRole('button', { name: 'Check again' })[0] as Element)
    expect((await screen.findByRole('alert')).textContent).toContain('Codex did not answer.')

    fireEvent.click(within(codex).getByRole('button', { name: 'Turn on' }))

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('checks again from the header', async () => {
    const apis = fakeApis({ limits: () => Promise.resolve(report) })
    renderPage(apis, '/usage?view=limits')
    await screen.findByTestId('usage-limits-codex')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(apis.usage.getLimits).toHaveBeenCalledWith({ refresh: true }))
  })
})
