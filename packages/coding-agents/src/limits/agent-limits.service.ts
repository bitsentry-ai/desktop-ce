import { z } from 'zod'
import {
  AGENT_PROVIDER_KEYS,
  type AgentLimitWindow,
  type AgentLimitsInput,
  type AgentLimitsReport,
  type AgentNotice,
  type AgentNoticeCode,
  type AgentProviderKey,
  type AgentProviderLimits,
  type AgentLimitsUnavailableReason,
  type AgentUsageAccess,
} from '@bitsentry-ce/core/features/agent-usage'
import { codingAgentsLogger as log } from '../logger.js'

export type ProviderLimitsResult =
  | { plan?: string; windows: AgentLimitWindow[] }
  | { unavailable: { reason: AgentLimitsUnavailableReason; notice: AgentNotice } }

/** Reads one provider's limits. It must stop work when `signal` aborts. */
export type ProviderLimitsReader = (signal: AbortSignal) => Promise<ProviderLimitsResult>

export interface AgentLimitsServiceOptions {
  access: { get(): Promise<AgentUsageAccess> }
  readers: Record<AgentProviderKey, ProviderLimitsReader>
  now?: () => number
  timeoutMs?: number
  maxAgeMs?: number
  minIntervalMs?: number
}

interface CachedLimits {
  limits: AgentProviderLimits
  readAtMs: number
  succeeded: boolean
}

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_AGE_MS = 5 * 60_000
const DEFAULT_MIN_INTERVAL_MS = 60_000

export function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

export function parseIsoTimestamp(value: string | null | undefined, rejectNonPositive = false): string | null {
  if (value === null || value === undefined) return null
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed) || (rejectNonPositive && parsed <= 0)) return null
  return new Date(parsed).toISOString()
}

export function parseJsonWithSchema<T>(text: string, schema: z.ZodType<T>): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** The provider's limits as unavailable, with the reason the user sees, or a notice more specific than the reason's. */
export function unavailableLimits(reason: AgentLimitsUnavailableReason, notice?: AgentNoticeCode): ProviderLimitsResult {
  const code = {
    not_allowed: 'limits_not_allowed',
    not_installed: 'limits_not_installed',
    not_signed_in: 'limits_not_signed_in',
    not_supported: 'limits_not_supported',
    failed: 'limits_read_failed',
  } as const
  return { unavailable: { reason, notice: { code: notice ?? code[reason] } } }
}

function toProviderLimits(provider: AgentProviderKey, checkedAtMs: number, result: ProviderLimitsResult): AgentProviderLimits {
  const checkedAt = new Date(checkedAtMs).toISOString()
  if ('unavailable' in result) return { provider, checkedAt, windows: [], unavailable: result.unavailable }
  if (result.plan === undefined) return { provider, checkedAt, windows: result.windows }
  return { provider, checkedAt, plan: result.plan, windows: result.windows }
}

/**
 * Subscription limits of the providers the user allowed. A report under five
 * minutes old is reused unless the caller asks for a refresh, and no provider
 * is asked more than once a minute. One provider failing never fails the report.
 */
export class AgentLimitsService {
  private readonly cache = new Map<AgentProviderKey, CachedLimits>()
  private readonly inFlight = new Map<AgentProviderKey, Promise<AgentProviderLimits>>()
  private readonly generations = new Map<AgentProviderKey, number>()
  private readonly options: AgentLimitsServiceOptions
  private readonly now: () => number

  constructor(options: AgentLimitsServiceOptions) {
    this.options = options
    this.now = options.now ?? Date.now
  }

  async getLimits(input: AgentLimitsInput): Promise<AgentLimitsReport> {
    const access = await this.options.access.get()
    const providers = await Promise.all(
      AGENT_PROVIDER_KEYS.map((provider) => {
        if (access[provider]) return this.providerLimits(provider, input.refresh)
        return toProviderLimits(provider, this.now(), unavailableLimits('not_allowed'))
      }),
    )
    return { checkedAt: new Date(this.now()).toISOString(), providers }
  }

  /** Drops what is cached or being read for a provider, after its account or access changed. */
  invalidate(provider: AgentProviderKey): void {
    this.cache.delete(provider)
    this.inFlight.delete(provider)
    this.generations.set(provider, (this.generations.get(provider) ?? 0) + 1)
  }

  private providerLimits(provider: AgentProviderKey, refresh: boolean): Promise<AgentProviderLimits> {
    const cached = this.cache.get(provider)
    if (cached !== undefined) {
      const age = this.now() - cached.readAtMs
      const minInterval = this.options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
      const maxAge = cached.succeeded ? this.options.maxAgeMs ?? DEFAULT_MAX_AGE_MS : minInterval
      if (age < minInterval || (!refresh && age < maxAge)) return Promise.resolve(cached.limits)
    }
    const pending = this.inFlight.get(provider)
    if (pending !== undefined) return pending
    const read = this.readProvider(provider).finally(() => {
      if (this.inFlight.get(provider) === read) this.inFlight.delete(provider)
    })
    this.inFlight.set(provider, read)
    return read
  }

  private async readProvider(provider: AgentProviderKey): Promise<AgentProviderLimits> {
    const generation = this.generations.get(provider) ?? 0
    const controller = new AbortController()
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<ProviderLimitsResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(unavailableLimits('failed'))
      }, timeoutMs)
    })
    let result: ProviderLimitsResult
    try {
      result = await Promise.race([this.options.readers[provider](controller.signal), timeout])
    } catch (error) {
      log.warn('[agent-limits] Could not read limits', { provider, error: error instanceof Error ? error.name : 'unknown' })
      result = unavailableLimits('failed')
    } finally {
      clearTimeout(timer)
    }
    const readAtMs = this.now()
    const limits = toProviderLimits(provider, readAtMs, result)
    if ((this.generations.get(provider) ?? 0) === generation) {
      this.cache.set(provider, { limits, readAtMs, succeeded: !('unavailable' in result) || result.unavailable.reason !== 'failed' })
    }
    return limits
  }
}
