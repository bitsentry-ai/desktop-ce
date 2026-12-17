import os from 'node:os'
import readline from 'node:readline'
import { z } from 'zod'
import type { AgentLimitWindow } from '@bitsentry-ce/core/features/agent-usage'
import type { AgentAccountDetails } from '../accounts/agent-account-details.js'
import { claudeCliEnv } from '../accounts/agent-cli-env.js'
import { createCommandInvocation } from '@bitsentry-ce/agent-providers/probe'
import { getAgentProcessRuntime, terminateProcessTree } from '@bitsentry-ce/agent-providers/process'
import { unavailableLimits, type ProviderLimitsReader, type ProviderLimitsResult } from './agent-limits.service.js'

const FIVE_HOURS_MINUTES = 5 * 60
const WEEK_MINUTES = 7 * 24 * 60
const DEFAULT_USAGE_TIMEOUT_MS = 15_000

const BARE_STREAM_JSON_CLAUDE_ARGS = [
  '--output-format', 'stream-json',
  '--verbose',
  '--input-format', 'stream-json',
  '--no-session-persistence',
  '--setting-sources', '',
  '--tools', '',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
]

const usageWindowSchema = z.object({ utilization: z.number().nullish(), resets_at: z.string().nullish() })
const moneySchema = z.object({ amount_minor: z.number(), currency: z.string(), exponent: z.number() })
const spendSchema = z.object({ enabled: z.boolean(), used: moneySchema, limit: moneySchema })

const claudeUsageSchema = z.object({
  rate_limits_available: z.boolean(),
  rate_limits: z
    .object({
      five_hour: usageWindowSchema.nullish(),
      seven_day: usageWindowSchema.nullish(),
      model_scoped: z
        .array(z.object({ display_name: z.string(), utilization: z.number().nullish(), resets_at: z.string().nullish() }))
        .nullish(),
      extra_usage: z
        .object({
          is_enabled: z.boolean().nullish(),
          monthly_limit: z.number().nullish(),
          used_credits: z.number().nullish(),
          utilization: z.number().nullish(),
        })
        .nullish(),
      spend: z.unknown().optional(),
    })
    .nullish(),
})
type ClaudeUsage = z.infer<typeof claudeUsageSchema>
type ClaudeRateLimits = NonNullable<ClaudeUsage['rate_limits']>

const CONTROL_REQUEST_IDS = { initialize: '1', usage: '2' } as const

const controlResponseSchema = z.object({
  type: z.literal('control_response'),
  response: z.object({ subtype: z.string(), request_id: z.string(), response: z.unknown().optional() }),
})

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

function isoOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString()
}

function scopeToken(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_')
}

function ratio(used: number | null | undefined, limit: number | null | undefined): number | undefined {
  if (typeof used !== 'number' || typeof limit !== 'number' || used < 0 || limit <= 0) return undefined
  const percent = (used / limit) * 100
  return Number.isFinite(percent) ? clampPercent(percent) : undefined
}

function spendPercent(limits: ClaudeRateLimits): number | undefined {
  const spend = spendSchema.safeParse(limits.spend).data
  if (spend?.enabled === true && spend.used.currency.trim() !== '' && spend.used.currency === spend.limit.currency && spend.used.exponent === spend.limit.exponent) {
    const percent = ratio(spend.used.amount_minor, spend.limit.amount_minor)
    if (percent !== undefined) return percent
  }
  const extra = limits.extra_usage
  if (extra?.is_enabled !== true) return undefined
  const percent = ratio(extra.used_credits, extra.monthly_limit) ?? extra.utilization
  return typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 ? clampPercent(percent) : undefined
}

function mapClaudeCodeUsage(usage: ClaudeUsage, plan?: string): ProviderLimitsResult {
  const limits = usage.rate_limits
  if (!usage.rate_limits_available || limits === null || limits === undefined) return unavailableLimits('not_supported')
  const windows: AgentLimitWindow[] = []
  const add = (id: string, kind: AgentLimitWindow['kind'], windowMinutes: number | null, utilization: number | null | undefined, resetsAt: string | null | undefined, scope?: string): void => {
    if (typeof utilization !== 'number') return
    const window: AgentLimitWindow = { id, kind, usedPercent: clampPercent(utilization), resetsAt: isoOrNull(resetsAt), windowMinutes }
    windows.push(scope === undefined ? window : { ...window, scope })
  }
  if (limits.five_hour) add('claude_code:five_hour', 'session', FIVE_HOURS_MINUTES, limits.five_hour.utilization, limits.five_hour.resets_at)
  if (limits.seven_day) add('claude_code:weekly', 'weekly', WEEK_MINUTES, limits.seven_day.utilization, limits.seven_day.resets_at)
  for (const scoped of limits.model_scoped ?? []) {
    add(`claude_code:weekly:${scopeToken(scoped.display_name)}`, 'weekly', WEEK_MINUTES, scoped.utilization, scoped.resets_at, scoped.display_name)
  }
  const spend = spendPercent(limits)
  if (spend !== undefined) add('claude_code:monthly_spend', 'monthly', null, spend, null)
  return plan === undefined ? { windows } : { plan, windows }
}

type UsageReply = { kind: 'reply'; value: unknown } | { kind: 'refused' } | { kind: 'timed_out' } | { kind: 'broken' }

type ClaudeControlRequest = { subtype: 'initialize' } | { subtype: 'get_usage'; skip_behaviors: boolean }

function controlRequest(requestId: string, request: ClaudeControlRequest): string {
  return `${JSON.stringify({ type: 'control_request', request_id: requestId, request })}\n`
}

function parseLine(line: string): z.infer<typeof controlResponseSchema> | undefined {
  try {
    const parsed = controlResponseSchema.safeParse(JSON.parse(line))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

async function askClaudeCodeUsage(binaryPath: string, signal: AbortSignal, timeoutMs: number): Promise<UsageReply> {
  signal.throwIfAborted()
  const invocation = createCommandInvocation(binaryPath, BARE_STREAM_JSON_CLAUDE_ARGS)
  const child = getAgentProcessRuntime().spawn(invocation.command, invocation.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: os.tmpdir(),
    detached: process.platform !== 'win32',
    env: { ...claudeCliEnv(), ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_AUTO_CONNECT_IDE: '0' },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  try {
    return await new Promise<UsageReply>((resolve, reject) => {
      timer = setTimeout(() => resolve({ kind: 'timed_out' }), timeoutMs)
      onAbort = () => reject(new Error('The limits read was stopped.'))
      signal.addEventListener('abort', onAbort, { once: true })
      child.once('error', () => resolve({ kind: 'broken' }))
      child.once('exit', () => resolve({ kind: 'broken' }))
      child.stdin.on('error', () => resolve({ kind: 'broken' }))
      child.stderr.resume()
      lines.on('line', (line) => {
        const message = parseLine(line)
        if (message === undefined) return
        const { subtype, request_id: requestId, response } = message.response
        if (requestId !== CONTROL_REQUEST_IDS.initialize && requestId !== CONTROL_REQUEST_IDS.usage) return
        if (subtype !== 'success') resolve({ kind: 'refused' })
        else if (requestId === CONTROL_REQUEST_IDS.initialize) child.stdin.write(controlRequest(CONTROL_REQUEST_IDS.usage, { subtype: 'get_usage', skip_behaviors: true }))
        else resolve({ kind: 'reply', value: response })
      })
      child.stdin.write(controlRequest(CONTROL_REQUEST_IDS.initialize, { subtype: 'initialize' }))
    })
  } finally {
    clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    lines.close()
    child.stdin.destroy()
    await terminateProcessTree(child)
  }
}

export interface ClaudeCodeLimitsReaderOptions {
  resolveBinary(): Promise<string | null>
  readAccount(binaryPath: string): Promise<AgentAccountDetails>
  timeoutMs?: number
}

/**
 * Claude Code limits of a claude.ai subscription, from a short-lived `claude`
 * process asked `initialize` then `get_usage`. Percentages arrive as 0 to 100.
 * Each model-scoped allowance is a weekly window named by its model, and the
 * extra usage budget, when turned on, is a monthly window. An account signed
 * in another way has none. A reply this app cannot read, or none in time,
 * means the CLI does not offer them; a process that breaks means the read failed.
 */
export function createClaudeCodeLimitsReader(options: ClaudeCodeLimitsReaderOptions): ProviderLimitsReader {
  return async (signal) => {
    signal.throwIfAborted()
    const binaryPath = await options.resolveBinary()
    signal.throwIfAborted()
    if (binaryPath === null) return unavailableLimits('not_installed')
    const account = await options.readAccount(binaryPath)
    if (account.signedIn === false) return unavailableLimits('not_signed_in')
    if (account.signedIn === null) return unavailableLimits('failed')
    if (account.method !== 'subscription') return unavailableLimits('not_supported')
    const reply = await askClaudeCodeUsage(binaryPath, signal, options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS)
    if (reply.kind === 'broken') return unavailableLimits('failed')
    if (reply.kind !== 'reply') return unavailableLimits('not_supported')
    const usage = claudeUsageSchema.safeParse(reply.value)
    if (!usage.success) return unavailableLimits('not_supported')
    return mapClaudeCodeUsage(usage.data, account.plan)
  }
}
