import { z } from 'zod'
import type { AgentAccountMethod, AgentNotice } from '@bitsentry-ce/core/features/agent-usage'
import { claudeCliEnv } from './agent-cli-env.js'
import { codexAccountReadSchema, codexPlanLabel, type CodexAccountSession } from './codex-account-session.js'
import type { runAgentCliCommand } from './runAgentCliCommand.js'

export type RunAgentCliCommand = typeof runAgentCliCommand

/** What a CLI says about its signed-in account. Never holds a credential. */
export interface AgentAccountDetails {
  signedIn: boolean | null
  method?: AgentAccountMethod
  email?: string
  plan?: string
  notice?: AgentNotice
}

const STATUS_TIMEOUT_MS = 10_000

const claudeAuthStatusSchema = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().nullish(),
  email: z.string().nullish(),
  subscriptionType: z.string().nullish(),
  planTier: z.string().nullish(),
})

const CLAUDE_PLAN_TIER_LABELS = new Map<string, string>([
  ['max_5x', 'Claude Max 5x'],
  ['max_20x', 'Claude Max 20x'],
])

const CLAUDE_SUBSCRIPTION_LABELS = new Map<string, string>([
  ['pro', 'Claude Pro'],
  ['max', 'Claude Max'],
  ['team', 'Claude Team'],
  ['enterprise', 'Claude Enterprise'],
])

const openCodeAuthListSchema = z.array(
  z.object({ id: z.string(), connections: z.array(z.object({ id: z.string() })) }),
)

function parseJsonOutput<T>(stdout: string, schema: z.ZodType<T>): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(stdout))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function claudeMethod(authMethod: string | null | undefined): AgentAccountMethod | undefined {
  if (authMethod === null || authMethod === undefined) return undefined
  if (authMethod === 'claude.ai') return 'subscription'
  if (/api[_-]?key/i.test(authMethod)) return 'api_key'
  return 'other'
}

function claudePlan(planTier: string | null | undefined, subscriptionType: string | null | undefined): string | undefined {
  const tier = planTier === null || planTier === undefined ? undefined : CLAUDE_PLAN_TIER_LABELS.get(planTier)
  if (tier !== undefined) return tier
  if (subscriptionType === null || subscriptionType === undefined) return undefined
  return CLAUDE_SUBSCRIPTION_LABELS.get(subscriptionType)
}

function withOptional(details: AgentAccountDetails, extra: { method?: AgentAccountMethod; email?: string | null; plan?: string }): AgentAccountDetails {
  const result = { ...details }
  if (extra.method !== undefined) result.method = extra.method
  if (typeof extra.email === 'string' && extra.email !== '') result.email = extra.email
  if (extra.plan !== undefined) result.plan = extra.plan
  return result
}

/** `claude auth status --json`, which exits non-zero when signed out. */
export async function readClaudeAccount(run: RunAgentCliCommand, binaryPath: string): Promise<AgentAccountDetails> {
  const result = await run(binaryPath, ['auth', 'status', '--json'], {
    timeoutMs: STATUS_TIMEOUT_MS,
    env: claudeCliEnv(),
  })
  const status = parseJsonOutput(result.stdout, claudeAuthStatusSchema)
  if (status === undefined) return { signedIn: null, notice: { code: 'account_status_unknown' } }
  if (!status.loggedIn) return { signedIn: false }
  return withOptional(
    { signedIn: true },
    { method: claudeMethod(status.authMethod), email: status.email, plan: claudePlan(status.planTier, status.subscriptionType) },
  )
}

/** `account/read` from the Codex app-server. */
export async function readCodexAccount(session: CodexAccountSession): Promise<AgentAccountDetails> {
  const read = await session.request('account/read', {}, codexAccountReadSchema)
  const account = read.account
  if (account === null || account === undefined) return { signedIn: false }
  let method: AgentAccountMethod = 'other'
  if (account.type === 'chatgpt') method = 'subscription'
  else if (account.type === 'apiKey') method = 'api_key'
  return withOptional({ signedIn: true }, { method, email: account.email, plan: codexPlanLabel(account.planType) })
}

/** OpenCode signs in per model provider, so the account is the number of providers with a connection. */
export async function readOpenCodeAccount(run: RunAgentCliCommand, binaryPath: string): Promise<AgentAccountDetails> {
  const result = await run(binaryPath, ['auth', 'list', '--format', 'json'], { timeoutMs: STATUS_TIMEOUT_MS })
  const integrations = parseJsonOutput(result.stdout, openCodeAuthListSchema)
  if (integrations === undefined) return { signedIn: null, notice: { code: 'account_status_unknown' } }
  const connected = integrations.filter((integration) => integration.connections.length > 0).length
  return {
    signedIn: connected > 0,
    method: 'other',
    notice: { code: 'account_providers_connected', count: connected },
  }
}
