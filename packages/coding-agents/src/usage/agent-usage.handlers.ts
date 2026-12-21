import {
  AGENT_USAGE_IPC_CHANNELS,
  agentCancelSignInInputSchema,
  agentLimitsInputSchema,
  agentProviderKeySchema,
  agentUsageSetAccessInputSchema,
  agentUsageSummaryInputSchema,
  assertAgentUsageTimeZone,
  type AgentAccount,
  type AgentLimitsReport,
  type AgentProviderKey,
  type AgentSignInState,
  type AgentUsageAccess,
  type AgentUsageSummary,
} from '@bitsentry-ce/core/features/agent-usage'
import type { AgentAccountsService } from '../accounts/agent-accounts.service.js'
import type { AgentLimitsService } from '../limits/agent-limits.service.js'
import type { AgentUsageService } from './agent-usage.service.js'

export interface AgentUsageHandlerServices {
  usage: Pick<AgentUsageService, 'getAccess' | 'setAccess' | 'getSummary'>
  limits: Pick<AgentLimitsService, 'getLimits'>
  accounts: Pick<AgentAccountsService, 'get' | 'startSignIn' | 'cancelSignIn' | 'signOut'>
}

export type AgentUsageIpcResult = AgentUsageAccess | AgentUsageSummary | AgentLimitsReport | AgentAccount | AgentSignInState

export interface AgentUsageIpcMain {
  handle(
    channel: string,
    listener: (_event: unknown, ...args: unknown[]) => AgentUsageIpcResult | Promise<AgentUsageIpcResult>,
  ): void
  removeHandler(channel: string): void
}

function parseProvider(value: unknown): AgentProviderKey {
  const parsed = agentProviderKeySchema.safeParse(value)
  if (!parsed.success) throw new Error('Unknown coding agent. Expected claude_code, codex, opencode or antigravity.')
  return parsed.data
}

/** Registers the usage, limits and account channels. Each handler checks its input, then calls one service method. */
export function registerAgentUsageHandlers(ipcMain: AgentUsageIpcMain, services: AgentUsageHandlerServices): void {
  ipcMain.handle(AGENT_USAGE_IPC_CHANNELS.getAccess, () => services.usage.getAccess())

  ipcMain.handle(AGENT_USAGE_IPC_CHANNELS.setAccess, (_event, ...args) => {
    const parsed = agentUsageSetAccessInputSchema.safeParse(args)
    if (!parsed.success) throw new Error('Usage access needs a coding agent and true or false.')
    return services.usage.setAccess(parsed.data[0], parsed.data[1])
  })

  ipcMain.handle(AGENT_USAGE_IPC_CHANNELS.getSummary, (_event, input) => {
    const parsed = agentUsageSummaryInputSchema.safeParse(input)
    if (!parsed.success) throw new Error('Usage needs a range of 24h, 7d, 30d or 90d and a time zone.')
    assertAgentUsageTimeZone(parsed.data.timeZone)
    return services.usage.getSummary(parsed.data)
  })

  ipcMain.handle(AGENT_USAGE_IPC_CHANNELS.getLimits, (_event, input) => {
    const parsed = agentLimitsInputSchema.safeParse(input)
    if (!parsed.success) throw new Error('Limits need refresh set to true or false.')
    return services.limits.getLimits(parsed.data)
  })

  ipcMain.handle(AGENT_USAGE_IPC_CHANNELS.getAccount, (_event, provider) => services.accounts.get(parseProvider(provider)))

  ipcMain.handle(AGENT_USAGE_IPC_CHANNELS.startSignIn, (_event, provider) =>
    services.accounts.startSignIn(parseProvider(provider)),
  )

  ipcMain.handle(AGENT_USAGE_IPC_CHANNELS.cancelSignIn, (_event, ...args) => {
    const parsed = agentCancelSignInInputSchema.safeParse(args)
    if (!parsed.success) throw new Error('Cancelling a sign in needs a coding agent and the sign-in id.')
    return services.accounts.cancelSignIn(parsed.data[0], parsed.data[1])
  })

  ipcMain.handle(AGENT_USAGE_IPC_CHANNELS.signOut, (_event, provider) => services.accounts.signOut(parseProvider(provider)))
}

/** Removes every channel {@link registerAgentUsageHandlers} added. */
export function unregisterAgentUsageHandlers(ipcMain: AgentUsageIpcMain): void {
  ipcMain.removeHandler(AGENT_USAGE_IPC_CHANNELS.getAccess)
  ipcMain.removeHandler(AGENT_USAGE_IPC_CHANNELS.setAccess)
  ipcMain.removeHandler(AGENT_USAGE_IPC_CHANNELS.getSummary)
  ipcMain.removeHandler(AGENT_USAGE_IPC_CHANNELS.getLimits)
  ipcMain.removeHandler(AGENT_USAGE_IPC_CHANNELS.getAccount)
  ipcMain.removeHandler(AGENT_USAGE_IPC_CHANNELS.startSignIn)
  ipcMain.removeHandler(AGENT_USAGE_IPC_CHANNELS.cancelSignIn)
  ipcMain.removeHandler(AGENT_USAGE_IPC_CHANNELS.signOut)
}
