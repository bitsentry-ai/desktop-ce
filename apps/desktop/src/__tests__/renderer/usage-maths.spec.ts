import { describe, expect, it } from 'vitest'
import {
  agentUsageRows,
  modelUsageRows,
  sharesOfTotal,
  usageSeries,
  usageTotals,
} from '@bitsentry-ce/components/usage/agent-usage-totals'
import { formatDuration, formatShare, formatTokenCount, formatUsd } from '@bitsentry-ce/components/usage/usage-format'
import {
  isLimitNearCap,
  limitWindowElapsedPercent,
  limitWindowLeftPercent,
  limitWindowRemainingMs,
} from '@bitsentry-ce/components/usage/agent-limit-window'
import { readUsageUrlState, writeUsageUrlState } from '@bitsentry-ce/components/usage/usage-url-state'
import { usageBucket, usageSource, usageSummary } from '../helpers/agentUsageFixtures'

const units = {
  days: (value: string) => `${value}d`,
  hours: (value: string) => `${value}h`,
  minutes: (value: string) => `${value}m`,
}

describe('usage formatting', () => {
  it('writes token counts compact with one decimal and plain below a thousand', () => {
    expect(formatTokenCount(24_800_000_000, 'en-US')).toBe('24.8B')
    expect(formatTokenCount(254_000_000, 'en-US')).toBe('254M')
    expect(formatTokenCount(81_700_000, 'en-US')).toBe('81.7M')
    expect(formatTokenCount(9_400, 'en-US')).toBe('9.4K')
    expect(formatTokenCount(999, 'en-US')).toBe('999')
    expect(formatTokenCount(0, 'en-US')).toBe('0')
  })

  it('writes dollars with cents below 10,000 and whole dollars from there', () => {
    expect(formatUsd(6036.07, 'en-US')).toBe('$6,036.07')
    expect(formatUsd(0, 'en-US')).toBe('$0.00')
    expect(formatUsd(55_137.4, 'en-US')).toBe('$55,137')
    expect(formatUsd(9999.994, 'en-US')).toBe('$9,999.99')
  })

  it('never shows a real but tiny share as 0.0%', () => {
    expect(formatShare(78.3, true, 'en-US')).toBe('78.3%')
    expect(formatShare(0, true, 'en-US')).toBe('<0.1%')
    expect(formatShare(0.04, true, 'en-US')).toBe('<0.1%')
    expect(formatShare(0, false, 'en-US')).toBe('0.0%')
  })

  it('writes remaining time in its two largest units', () => {
    expect(formatDuration((4 * 60 + 10) * 60_000, units, 'en-US')).toBe('4h 10m')
    expect(formatDuration((40 * 60 + 5) * 60_000, units, 'en-US')).toBe('1d 16h')
    expect(formatDuration(12 * 60_000 + 30_000, units, 'en-US')).toBe('12m')
    expect(formatDuration(10_000, units, 'en-US')).toBe('1m')
    expect(formatDuration(0, units, 'en-US')).toBe('0m')
  })
})

describe('sharesOfTotal', () => {
  it('rounds to one decimal and always adds up to 100', () => {
    const shares = sharesOfTotal([1, 1, 1])
    expect(shares).toEqual([33.4, 33.3, 33.3])
    expect(shares.reduce((sum, value) => sum + value * 10, 0)).toBe(1000)
    const skewed = sharesOfTotal([4724.8, 1214.45, 96.82, 0.01])
    expect(Math.round(skewed.reduce((sum, value) => sum + value * 10, 0))).toBe(1000)
  })

  it('is all zeros when nothing was used', () => {
    expect(sharesOfTotal([0, 0])).toEqual([0, 0])
  })
})

describe('usage totals', () => {
  const summary = usageSummary({
    buckets: [
      usageBucket({
        start: '2026-12-08T00:00:00.000Z',
        provider: 'claude_code',
        model: 'claude-opus-5-5',
        tokens: { uncachedInput: 100, cachedInput: 1000, cacheWrite: 50, output: 20 },
        costUsd: 3,
        costByType: { input: 1, cacheRead: 1, cacheWrite: 0.5, output: 0.5 },
        cacheSavingsUsd: 4,
      }),
      usageBucket({
        start: '2026-12-10T00:00:00.000Z',
        provider: 'claude_code',
        model: 'claude-opus-5-5',
        tokens: { uncachedInput: 10, cachedInput: 0, cacheWrite: 0, output: 10 },
        costUsd: 1,
        costByType: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 },
      }),
      usageBucket({
        start: '2026-12-10T00:00:00.000Z',
        provider: 'codex',
        model: 'gpt-6.2-sol',
        tokens: { uncachedInput: 500, cachedInput: 0, cacheWrite: 0, output: 500 },
        costUsd: 1,
        costByType: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 },
      }),
      usageBucket({
        start: '2026-12-10T00:00:00.000Z',
        provider: 'opencode',
        model: 'kimi-k3.1-pro',
        tokens: { uncachedInput: 5000, cachedInput: 0, cacheWrite: 0, output: 0 },
        costSource: 'unpriced',
      }),
    ],
    sources: [
      usageSource('claude_code', { sessions: 3 }),
      usageSource('codex', { sessions: 2 }),
      usageSource('opencode', { sessions: 1 }),
      usageSource('antigravity', { status: 'not_allowed' }),
    ],
    prices: { source: 'x', generatedAt: '2026-12-14T00:00:00.000Z', unpricedModels: ['kimi-k3.1-pro'] },
  })

  it('adds every bucket and every source session', () => {
    const totals = usageTotals(summary)
    expect(totals.costUsd).toBe(5)
    expect(totals.processedTokens).toBe(1170 + 20 + 1000 + 5000)
    expect(totals.tokens).toEqual({ uncachedInput: 5610, cachedInput: 1000, cacheWrite: 50, output: 530 })
    expect(totals.costByType).toEqual({ input: 2, cacheRead: 1, cacheWrite: 0.5, output: 1.5 })
    expect(totals.cacheSavingsUsd).toBe(4)
    expect(totals.sessions).toBe(6)
  })

  it('lists agents with data by the measure first and agents without data last', () => {
    const byCost = agentUsageRows(summary, 'cost')
    expect(byCost.map((row) => row.provider)).toEqual(['claude_code', 'codex', 'opencode', 'antigravity'])
    expect(byCost.map((row) => row.share)).toEqual([80, 20, 0, 0])
    expect(byCost[3]?.hasData).toBe(false)
    const byTokens = agentUsageRows(summary, 'tokens')
    expect(byTokens.map((row) => row.provider)).toEqual(['opencode', 'claude_code', 'codex', 'antigravity'])
    expect(byTokens.reduce((sum, row) => sum + row.share * 10, 0)).toBe(1000)
  })

  it('totals each model and leaves unpriced models out of cost shares', () => {
    const rows = modelUsageRows(summary, 'cost')
    expect(rows.map((row) => row.model)).toEqual(['claude-opus-5-5', 'gpt-6.2-sol', 'kimi-k3.1-pro'])
    expect(rows[0]).toMatchObject({ costUsd: 4, processedTokens: 1190, priced: true, share: 80 })
    expect(rows[2]).toMatchObject({ priced: false, share: null })
    const byTokens = modelUsageRows(summary, 'tokens')
    expect(byTokens[0]).toMatchObject({ model: 'kimi-k3.1-pro', share: expect.any(Number) })
  })

  it('has one point per day in the window, with empty days as zero', () => {
    const points = usageSeries(summary, 'cost')
    expect(points).toHaveLength(7)
    expect(points.map((point) => point.total)).toEqual([3, 0, 2, 0, 0, 0, 0])
    expect(points[2]?.values).toEqual({ claude_code: 1, codex: 1, opencode: 0, antigravity: 0 })
    expect(new Date(points[6]?.start ?? 0).toISOString()).toBe('2026-12-14T00:00:00.000Z')
  })

  it('counts local days in the summary time zone', () => {
    const points = usageSeries(
      usageSummary({
        timeZone: 'America/New_York',
        since: '2026-12-08T05:00:00.000Z',
        until: '2026-12-14T15:30:00.000Z',
        buckets: [usageBucket({ start: '2026-12-09T05:00:00.000Z', provider: 'codex', model: 'm', costUsd: 2 })],
      }),
      'cost',
    )
    expect(points).toHaveLength(7)
    expect(points[1]).toMatchObject({ start: Date.parse('2026-12-09T05:00:00.000Z'), total: 2 })
  })

  it('has 24 hourly points for the 24 hour range', () => {
    const points = usageSeries(
      usageSummary({
        range: '24h',
        resolution: 'hour',
        since: '2026-12-13T16:00:00.000Z',
        until: '2026-12-14T15:30:00.000Z',
      }),
      'tokens',
    )
    expect(points).toHaveLength(24)
    expect(points.every((point) => point.total === 0)).toBe(true)
  })
})

describe('limit windows', () => {
  const window = { id: 'w', kind: 'session' as const, usedPercent: 96, resetsAt: '2026-12-14T19:00:00.000Z', windowMinutes: 300 }
  const now = Date.parse('2026-12-14T15:00:00.000Z')

  it('places the tick at the share of the window already passed', () => {
    expect(limitWindowElapsedPercent(window, now)).toBe(20)
    expect(limitWindowElapsedPercent({ ...window, windowMinutes: null }, now)).toBeNull()
    expect(limitWindowElapsedPercent({ ...window, resetsAt: null }, now)).toBeNull()
  })

  it('reports the time left until the reset, never below zero', () => {
    expect(limitWindowRemainingMs(window, now)).toBe(4 * 3_600_000)
    expect(limitWindowRemainingMs(window, Date.parse('2026-12-15T00:00:00.000Z'))).toBe(0)
  })

  it('warns from 90% used, as the page rounds it', () => {
    expect(isLimitNearCap({ ...window, usedPercent: 90 })).toBe(true)
    expect(isLimitNearCap({ ...window, usedPercent: 89.6 })).toBe(true)
    expect(isLimitNearCap({ ...window, usedPercent: 89.4 })).toBe(false)
  })

  it('shows what is left so that it and the rounded use always add up to 100', () => {
    expect(limitWindowLeftPercent({ ...window, usedPercent: 89.6 })).toBe(10)
    expect(limitWindowLeftPercent({ ...window, usedPercent: 89.5 })).toBe(10)
    expect(limitWindowLeftPercent({ ...window, usedPercent: 120 })).toBe(0)
    expect(limitWindowLeftPercent({ ...window, usedPercent: -5 })).toBe(100)
  })
})

describe('usage URL state', () => {
  it('defaults to cost over 30 days and ignores unknown values', () => {
    expect(readUsageUrlState(new URLSearchParams(''))).toEqual({ view: 'cost', range: '30d' })
    expect(readUsageUrlState(new URLSearchParams('view=pie&range=1y'))).toEqual({ view: 'cost', range: '30d' })
    expect(readUsageUrlState(new URLSearchParams('view=limits&range=24h'))).toEqual({ view: 'limits', range: '24h' })
  })

  it('writes one change and keeps the rest', () => {
    const next = writeUsageUrlState(new URLSearchParams('view=tokens&range=7d&x=1'), { range: '90d' })
    expect(next.get('view')).toBe('tokens')
    expect(next.get('range')).toBe('90d')
    expect(next.get('x')).toBe('1')
  })
})
