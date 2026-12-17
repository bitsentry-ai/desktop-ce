import { z } from 'zod'
import type { AgentLimitWindow, AgentLimitWindowKind } from '@bitsentry-ce/core/features/agent-usage'
import {
  codexAccountReadSchema,
  codexPlanLabel,
  type CodexAccountSession,
  type OpenCodexAccountSession,
} from '../accounts/codex-account-session.js'
import { unavailableLimits, type ProviderLimitsReader, type ProviderLimitsResult } from './agent-limits.service.js'

const DAY_MINUTES = 24 * 60
const WEEK_MINUTES = 7 * DAY_MINUTES
const MONTH_MIN_MINUTES = 28 * DAY_MINUTES

const codexLimitWindowSchema = z.object({
  usedPercent: z.number(),
  windowDurationMins: z.number().nullish(),
  resetsAt: z.number().nullish(),
})

const codexLimitSnapshotSchema = z.object({
  limitId: z.string().nullish(),
  primary: codexLimitWindowSchema.nullish(),
  secondary: codexLimitWindowSchema.nullish(),
  planType: z.string().nullish(),
  individualLimit: z.object({ remainingPercent: z.number(), resetsAt: z.number().nullish() }).nullish(),
})

const codexRateLimitsReadSchema = z.object({
  rateLimits: codexLimitSnapshotSchema.nullish(),
  rateLimitsByLimitId: z.object({ codex: codexLimitSnapshotSchema.nullish() }).nullish(),
})
export type CodexRateLimitsRead = z.infer<typeof codexRateLimitsReadSchema>

/** Codex's plan name and limit windows, as the app shows them. */
export interface CodexLimits {
  plan?: string
  windows: AgentLimitWindow[]
}

const MONTHLY_PLANS = new Set(['free', 'go'])

function windowKind(minutes: number | null, fallback: AgentLimitWindowKind): AgentLimitWindowKind {
  if (minutes === null) return fallback
  if (minutes <= DAY_MINUTES) return 'session'
  if (minutes === WEEK_MINUTES) return 'weekly'
  if (minutes >= MONTH_MIN_MINUTES) return 'monthly'
  return 'other'
}

function isoFromSeconds(seconds: number | null | undefined): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null
  return new Date(seconds * 1000).toISOString()
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

function mapWindow(id: string, window: z.infer<typeof codexLimitWindowSchema>, fallback: AgentLimitWindowKind): AgentLimitWindow {
  const minutes = window.windowDurationMins
  const windowMinutes = typeof minutes === 'number' && Number.isInteger(minutes) && minutes > 0 ? minutes : null
  return {
    id,
    kind: windowKind(windowMinutes, fallback),
    usedPercent: clampPercent(window.usedPercent),
    resetsAt: isoFromSeconds(window.resetsAt),
    windowMinutes,
  }
}

/**
 * Maps Codex's `codex` limit to windows. The kind comes from the window's
 * length. A window without one is named by its slot: the primary window is a
 * month on Free and Go plans and a session elsewhere, the secondary is a week.
 * A seat's credit limit is a monthly window. `resetsAt` arrives in epoch seconds.
 */
export function mapCodexRateLimits(read: CodexRateLimitsRead, accountPlanType?: string | null): CodexLimits {
  const snapshot = read.rateLimitsByLimitId?.codex ?? read.rateLimits
  if (snapshot === null || snapshot === undefined) return { windows: [] }
  if (typeof snapshot.limitId === 'string' && snapshot.limitId !== 'codex') return { windows: [] }
  const planType = (snapshot.planType ?? accountPlanType ?? '').toLowerCase()
  const windows: AgentLimitWindow[] = []
  if (snapshot.primary) windows.push(mapWindow('codex:primary', snapshot.primary, MONTHLY_PLANS.has(planType) ? 'monthly' : 'session'))
  if (snapshot.secondary) windows.push(mapWindow('codex:secondary', snapshot.secondary, 'weekly'))
  const individual = snapshot.individualLimit
  if (individual && Number.isFinite(individual.remainingPercent)) {
    windows.push({
      id: 'codex:individual',
      kind: 'monthly',
      usedPercent: clampPercent(100 - individual.remainingPercent),
      resetsAt: isoFromSeconds(individual.resetsAt),
      windowMinutes: null,
    })
  }
  const plan = codexPlanLabel(snapshot.planType)
  return plan === undefined ? { windows } : { plan, windows }
}

/** Reads the signed-in account, then its limits, from one app-server session. */
export async function readCodexLimits(session: CodexAccountSession): Promise<ProviderLimitsResult> {
  const account = await session.request('account/read', {}, codexAccountReadSchema)
  if (account.account === null || account.account === undefined) return unavailableLimits('not_signed_in')
  if (account.account.type !== 'chatgpt') return unavailableLimits('not_supported')
  const limits = await session.request('account/rateLimits/read', {}, codexRateLimitsReadSchema)
  const mapped = mapCodexRateLimits(limits, account.account.planType)
  const plan = mapped.plan ?? codexPlanLabel(account.account.planType)
  return plan === undefined ? { windows: mapped.windows } : { plan, windows: mapped.windows }
}

/** Reads Codex limits from a short-lived app-server, which is closed when the read ends or `signal` aborts. */
export function createCodexLimitsReader(options: {
  resolveBinary(): Promise<string | null>
  openSession: OpenCodexAccountSession
}): ProviderLimitsReader {
  return async (signal) => {
    signal.throwIfAborted()
    const binaryPath = await options.resolveBinary()
    if (binaryPath === null) return unavailableLimits('not_installed')
    signal.throwIfAborted()
    const session = await options.openSession(binaryPath)
    const close = (): void => {
      void session.close()
    }
    signal.addEventListener('abort', close, { once: true })
    try {
      signal.throwIfAborted()
      return await readCodexLimits(session)
    } finally {
      signal.removeEventListener('abort', close)
      await session.close()
    }
  }
}
