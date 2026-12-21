import { homedir } from 'os'
import path from 'path'
import { AGENT_USAGE_IPC_CHANNELS, type AgentProviderKey, type AgentSignInState } from '@bitsentry-ce/core/features/agent-usage'
import { queryReadOnlySqlite } from '@bitsentry-ce/core/features/desktop/query-read-only-sqlite'
import { AgentAccountsService } from '../accounts/agent-accounts.service.js'
import { AgentSignInFlows } from '../accounts/agent-sign-in-flows.js'
import { openCodexAccountSession } from '../accounts/codex-account-session.js'
import { runAgentCliCommand } from '../accounts/runAgentCliCommand.js'
import { detectBinary, resolveProviderBinaryWithVersion } from '../cli-probe.service.js'
import type { CodingAgentsSettingsStore } from '../coding-agents-provider.service.js'
import { AgentLimitsService } from '../limits/agent-limits.service.js'
import { createAntigravityLimitsReader } from '../limits/createAntigravityLimitsReader.js'
import { createClaudeCodeLimitsReader } from '../limits/createClaudeCodeLimitsReader.js'
import { createCodexLimitsReader } from '../limits/codex-limits.js'
import { createOpenCodeGoLimitsReader } from '../limits/createOpenCodeGoLimitsReader.js'
import { readClaudeAccount } from '../accounts/agent-account-details.js'
import type { CLIProbeResult, LocalAiSettings } from '../types.js'
import { AgentUsageService } from './agent-usage.service.js'
import type { AgentUsageHandlerServices } from './agent-usage.handlers.js'
import { UsageAccessStore } from './usage-access-store.js'
import { UsageScanCache } from './usage-scan-cache.js'

export interface DesktopAgentUsageDependencies {
  db: CodingAgentsSettingsStore
  localAiProvider: {
    getSettings(): LocalAiSettings
    probe(provider: AgentProviderKey): Promise<CLIProbeResult>
    getCachedResolvedBinary?(provider: AgentProviderKey): Promise<string | null>
  }
  userDataPath: string
  openExternal(url: string): Promise<void>
  /** The window that gets sign-in updates, or null while there is none. */
  getWindow(): { isDestroyed(): boolean; webContents: { send(channel: string, payload: AgentSignInState): void } } | null
}

export interface DesktopAgentUsage extends AgentUsageHandlerServices {
  /** Ends every sign-in flow and stops its process. Call on app quit. */
  destroy(): Promise<void>
}

const SETTINGS_KEYS = {
  claude_code: 'claudeCode',
  codex: 'codex',
  opencode: 'opencode',
  antigravity: 'antigravity',
} as const satisfies Record<AgentProviderKey, keyof LocalAiSettings>

/** Builds the usage, limits and account services the Desktop main process exposes over IPC. */
export function createDesktopAgentUsage(dependencies: DesktopAgentUsageDependencies): DesktopAgentUsage {
  const { localAiProvider } = dependencies
  const configuredBinary = (provider: AgentProviderKey): string => localAiProvider.getSettings()[SETTINGS_KEYS[provider]].binaryPath
  const resolveBinary = async (provider: AgentProviderKey): Promise<string | null> =>
    (await localAiProvider.getCachedResolvedBinary?.(provider)) ?? detectBinary(provider, configuredBinary(provider))

  const access = new UsageAccessStore(dependencies.db)
  const limits = new AgentLimitsService({
    access,
    readers: {
      claude_code: createClaudeCodeLimitsReader({
        resolveBinary: () => resolveBinary('claude_code'),
        readAccount: (binaryPath) => readClaudeAccount(runAgentCliCommand, binaryPath),
      }),
      codex: createCodexLimitsReader({ resolveBinary: () => resolveBinary('codex'), openSession: openCodexAccountSession }),
      opencode: createOpenCodeGoLimitsReader({ env: process.env, homeDir: homedir(), query: queryReadOnlySqlite }),
      antigravity: createAntigravityLimitsReader({
        resolveBinary: () => resolveProviderBinaryWithVersion('antigravity', configuredBinary('antigravity')),
      }),
    },
  })
  const flows = new AgentSignInFlows({
    publish: (state) => {
      const window = dependencies.getWindow()
      if (window === null || window.isDestroyed()) return
      window.webContents.send(AGENT_USAGE_IPC_CHANNELS.signInStateEvent, state)
    },
    openExternal: dependencies.openExternal,
    onSignedIn: (provider) => {
      limits.invalidate(provider)
      void accounts.reprobe(provider).catch(() => undefined)
    },
  })
  const accounts = new AgentAccountsService({
    probe: (provider) => localAiProvider.probe(provider),
    resolveBinary,
    runCommand: runAgentCliCommand,
    openCodexSession: openCodexAccountSession,
    flows,
    onAccountChanged: (provider) => {
      limits.invalidate(provider)
    },
  })
  const usage = new AgentUsageService({
    access,
    cache: new UsageScanCache(path.join(dependencies.userDataPath, 'agent-usage', 'usage-scan-cache-v1.json')),
    env: process.env,
    homeDir: homedir(),
    querySqlite: queryReadOnlySqlite,
    onAccessChanged: (provider) => {
      limits.invalidate(provider)
    },
  })
  return { usage, limits, accounts, destroy: () => flows.destroy() }
}
