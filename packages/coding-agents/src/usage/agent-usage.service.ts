import {
  AGENT_MODEL_PRICES,
  AGENT_PROVIDER_KEYS,
  AgentUsageBucketClock,
  aggregateAgentUsage,
  agentUsageWindow,
  dedupeAgentUsageRecords,
  type AgentModelPriceTable,
  type AgentProviderKey,
  type AgentUsageAccess,
  type AgentUsageRecord,
  type AgentUsageSource,
  type AgentUsageSummary,
  type AgentUsageSummaryInput,
} from '@bitsentry-ce/core/features/agent-usage'
import { codingAgentsLogger as log } from '../logger.js'
import { claudeCodeUsageReader } from './claude-code-usage-reader.js'
import { codexUsageReader } from './codex-usage-reader.js'
import type { OpenCodeSqliteQuery } from './opencode-usage-reader.js'
import type { UsageAccessStore } from './usage-access-store.js'
import type { UsageScanCache } from './usage-scan-cache.js'
import {
  scanAntigravityUsage,
  scanOpenCodeUsage,
  scanTranscriptUsage,
  type ProviderUsageScan,
  type UsageScanContext,
} from './usage-scanner.js'

export interface AgentUsageServiceOptions {
  access: UsageAccessStore
  cache: UsageScanCache
  env: NodeJS.ProcessEnv
  homeDir: string
  querySqlite: OpenCodeSqliteQuery
  prices?: AgentModelPriceTable
  now?: () => number
  /** Called after a provider's access changes, so limits cached for it are dropped. */
  onAccessChanged?: (provider: AgentProviderKey) => void
}

type ProviderScanner = (context: UsageScanContext, query: OpenCodeSqliteQuery) => Promise<ProviderUsageScan>

const PROVIDER_SCANNERS: Record<AgentProviderKey, ProviderScanner> = {
  claude_code: (context) => scanTranscriptUsage(claudeCodeUsageReader, context),
  codex: (context) => scanTranscriptUsage(codexUsageReader, context),
  opencode: (context, query) => scanOpenCodeUsage(context, query),
  antigravity: (context, query) => scanAntigravityUsage(context, query),
}

type ProviderScanOutcome =
  | { kind: 'not_allowed' }
  | { kind: 'failed' }
  | { kind: 'scanned'; scan: ProviderUsageScan }

function sourceFor(provider: AgentProviderKey, outcome: ProviderScanOutcome, sessions: number): AgentUsageSource {
  const empty = { provider, sessions: 0, scannedFiles: 0, skippedFiles: 0 }
  if (outcome.kind === 'not_allowed') return { ...empty, status: 'not_allowed', notice: { code: 'usage_not_allowed' } }
  if (outcome.kind === 'failed') return { ...empty, status: 'failed', notice: { code: 'usage_read_failed' } }
  const { scan } = outcome
  const counts = { provider, sessions, scannedFiles: scan.scannedFiles, skippedFiles: scan.skippedFiles }
  if (!scan.found) return { ...counts, status: 'not_found', notice: { code: 'usage_history_not_found' } }
  if (scan.skippedFiles > 0 && scan.skippedFiles === scan.scannedFiles) {
    return { ...counts, status: 'failed', notice: { code: 'usage_read_failed' } }
  }
  if (scan.skippedFiles > 0) {
    return { ...counts, status: 'partial', notice: { code: 'usage_files_skipped', count: scan.skippedFiles } }
  }
  if (scan.skippedRecords > 0) {
    return { ...counts, status: 'partial', notice: { code: 'usage_records_skipped', count: scan.skippedRecords } }
  }
  return { ...counts, status: 'ok' }
}

/**
 * Token usage of the coding agent CLIs, read from the history they keep on this
 * machine. Nothing is read for a provider until the user allows it, and nothing
 * leaves the machine.
 */
export class AgentUsageService {
  private readonly scans = new Map<AgentProviderKey, Promise<ProviderUsageScan>>()
  private readonly prices: AgentModelPriceTable
  private readonly now: () => number

  constructor(private readonly options: AgentUsageServiceOptions) {
    this.prices = options.prices ?? AGENT_MODEL_PRICES
    this.now = options.now ?? Date.now
  }

  getAccess(): Promise<AgentUsageAccess> {
    return this.options.access.get()
  }

  async setAccess(provider: AgentProviderKey, allowed: boolean): Promise<AgentUsageAccess> {
    const access = await this.options.access.set(provider, allowed)
    this.options.onAccessChanged?.(provider)
    return access
  }

  async getSummary(input: AgentUsageSummaryInput): Promise<AgentUsageSummary> {
    const clock = new AgentUsageBucketClock(input.timeZone)
    const readAtMs = this.now()
    const window = agentUsageWindow(input.range, clock, readAtMs)
    const access = await this.options.access.get()
    await this.options.cache.load()

    const outcomes = await Promise.all(
      AGENT_PROVIDER_KEYS.map(async (provider) => [provider, await this.scanProvider(provider, access[provider], readAtMs)] as const),
    )
    await this.options.cache.persist()

    const records: AgentUsageRecord[] = []
    for (const [, outcome] of outcomes) {
      if (outcome.kind !== 'scanned') continue
      for (const record of outcome.scan.records) records.push(record)
    }
    const aggregate = aggregateAgentUsage({
      records: dedupeAgentUsageRecords(records),
      window,
      clock,
      prices: this.prices,
    })

    return {
      range: input.range,
      resolution: window.resolution,
      timeZone: input.timeZone,
      since: new Date(window.sinceMs).toISOString(),
      until: new Date(window.untilMs).toISOString(),
      readAt: new Date(readAtMs).toISOString(),
      buckets: aggregate.buckets,
      sources: outcomes.map(([provider, outcome]) =>
        sourceFor(provider, outcome, aggregate.sessionsByProvider.get(provider) ?? 0),
      ),
      prices: {
        source: this.prices.source,
        generatedAt: this.prices.generatedAt,
        unpricedModels: aggregate.unpricedModels,
      },
    }
  }

  private async scanProvider(provider: AgentProviderKey, allowed: boolean, nowMs: number): Promise<ProviderScanOutcome> {
    if (!allowed) return { kind: 'not_allowed' }
    const scanner = PROVIDER_SCANNERS[provider]
    let pending = this.scans.get(provider)
    if (pending === undefined) {
      const context: UsageScanContext = {
        cache: this.options.cache,
        env: this.options.env,
        homeDir: this.options.homeDir,
        nowMs,
      }
      pending = scanner(context, this.options.querySqlite)
      this.scans.set(provider, pending)
      void pending.finally(() => this.scans.delete(provider)).catch(() => undefined)
    }
    try {
      return { kind: 'scanned', scan: await pending }
    } catch (error) {
      log.warn('[agent-usage] Could not read usage history', { provider, error: String(error) })
      return { kind: 'failed' }
    }
  }
}
