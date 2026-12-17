import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { JsonObject } from '@bitsentry-ce/core/shared/json'
import type {
  AgentLimitsReport,
  AgentProviderKey,
  AgentUsageBucket,
  AgentUsageSource,
  AgentUsageSummary,
} from '@bitsentry-ce/core/features/agent-usage'
import { spyOnTranslation } from './spyOnTranslation'

export function usageBucket(overrides: Partial<AgentUsageBucket> & Pick<AgentUsageBucket, 'start' | 'provider' | 'model'>): AgentUsageBucket {
  return {
    tokens: { uncachedInput: 0, cachedInput: 0, cacheWrite: 0, output: 0 },
    costUsd: 0,
    costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    cacheSavingsUsd: 0,
    costSource: 'price_list',
    records: 1,
    ...overrides,
  }
}

export function usageSource(provider: AgentProviderKey, overrides: Partial<AgentUsageSource> = {}): AgentUsageSource {
  return { provider, status: 'ok', sessions: 0, scannedFiles: 0, skippedFiles: 0, ...overrides }
}

export function usageSummary(overrides: Partial<AgentUsageSummary> = {}): AgentUsageSummary {
  return {
    range: '7d',
    resolution: 'day',
    timeZone: 'UTC',
    since: '2026-12-08T00:00:00.000Z',
    until: '2026-12-14T15:30:00.000Z',
    readAt: '2026-12-14T15:30:00.000Z',
    buckets: [],
    sources: [usageSource('claude_code'), usageSource('codex'), usageSource('opencode'), usageSource('antigravity')],
    prices: {
      source: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
      generatedAt: '2026-12-14T00:00:00.000Z',
      unpricedModels: [],
    },
    ...overrides,
  }
}

export function limitsReport(providers: AgentLimitsReport['providers']): AgentLimitsReport {
  return { checkedAt: '2026-12-14T15:28:00.000Z', providers }
}

function load(name: string): Record<string, string> {
  return JSON.parse(readFileSync(resolve(process.cwd(), `../../packages/i18n/src/locales/en-US/${name}.json`), 'utf8')) as Record<string, string>
}

const english = { ...load('usage'), ...load('common'), ...load('navigation') }

function fill(text: string, options: JsonObject): string {
  return text.replace(/{{(\w+)}}/g, (_match, name: string) => String(options[name] ?? `{{${name}}}`))
}

/** Makes `useTranslation` return the real English Usage strings, with plurals and interpolation. */
export function spyOnUsageTranslation(): void {
  spyOnTranslation((key, options: JsonObject = {}) => {
    const pluralForm = options.count === 1 ? 'one' : 'other'
    const plural = typeof options.count === 'number' ? english[`${key}_${pluralForm}`] : undefined
    return fill(plural ?? english[key] ?? key, options)
  })
}
