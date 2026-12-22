import { describe, expect, it } from 'vitest'
import { usageSeries, usageTotals } from '@bitsentry-ce/components/usage/agent-usage-totals'
import { usageBucket, usageSource, usageSummary } from '../helpers/agentUsageFixtures'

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
})
