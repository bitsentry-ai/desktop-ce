import { z } from 'zod'
import type { AgentAccount, AgentProviderKey, AgentSignInState } from '@bitsentry-ce/core/features/agent-usage'
import { claudeCliEnv } from './agent-cli-env.js'
import { codingAgentsLogger as log } from '../logger.js'
import type { CLIProbeResult } from '../types.js'
import {
  readClaudeAccount,
  readCodexAccount,
  readOpenCodeAccount,
  type AgentAccountDetails,
  type RunAgentCliCommand,
} from './agent-account-details.js'
import type { AgentSignInFlows, SignInFlowDriver } from './agent-sign-in-flows.js'
import type { CodexAccountSession, OpenCodexAccountSession } from './codex-account-session.js'
import { createCliLoginDriver } from './createCliLoginDriver.js'
import { createCodexLoginDriver } from './createCodexLoginDriver.js'

const CLAUDE_SIGN_IN_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com'] as const
const CAN_CAPTURE_CLAUDE_BROWSER_WITH_POSIX_SHELL = process.platform !== 'win32'

const SIGN_OUT_TIMEOUT_MS = 30_000

export interface AgentAccountsServiceOptions {
  probe(provider: AgentProviderKey): Promise<CLIProbeResult>
  resolveBinary(provider: AgentProviderKey): Promise<string | null>
  runCommand: RunAgentCliCommand
  openCodexSession: OpenCodexAccountSession
  flows: AgentSignInFlows
  /** Called after a sign out, so probe and limit caches for the provider are dropped. */
  onAccountChanged(provider: AgentProviderKey): void
}

interface ProviderAccess {
  details: AgentAccountDetails
  canSignIn: boolean
  canSignOut: boolean
}

function signedInFromProbe(probe: CLIProbeResult): boolean | null {
  if (probe.auth.status === 'authenticated') return true
  if (probe.auth.status === 'unauthenticated') return false
  return null
}

function antigravityDetails(signedIn: boolean | null): AgentAccountDetails {
  if (signedIn === null) return { signedIn, notice: { code: 'account_status_unknown' } }
  if (!signedIn) return { signedIn, notice: { code: 'account_sign_in_needs_terminal' } }
  return { signedIn }
}

/**
 * Who is signed in to each coding agent CLI, plus sign in and sign out through
 * the CLI's own commands. The CLI keeps its credentials; this service never
 * reads them.
 */
export class AgentAccountsService {
  private readonly options: AgentAccountsServiceOptions
  private readonly probing = new Map<AgentProviderKey, Promise<CLIProbeResult>>()

  constructor(options: AgentAccountsServiceOptions) {
    this.options = options
  }

  /** Probes the CLI again, or joins a probe of it that is already running. */
  reprobe(provider: AgentProviderKey): Promise<CLIProbeResult> {
    let pending = this.probing.get(provider)
    if (pending === undefined) {
      pending = this.options.probe(provider).finally(() => this.probing.delete(provider))
      this.probing.set(provider, pending)
    }
    return pending
  }

  async get(provider: AgentProviderKey): Promise<AgentAccount> {
    const probe = await this.reprobe(provider)
    const base: AgentAccount = {
      provider,
      installed: probe.installed,
      version: probe.version,
      signedIn: signedInFromProbe(probe),
      canSignIn: false,
      canSignOut: false,
    }
    const binaryPath = probe.installed ? await this.options.resolveBinary(provider) : null
    if (binaryPath === null) return base
    let access: ProviderAccess
    try {
      access = await this.readAccess(provider, binaryPath, probe)
    } catch (error) {
      log.warn('[agent-accounts] Could not read account status', { provider, error: error instanceof Error ? error.name : 'unknown' })
      return { ...base, notice: { code: 'account_status_unknown' } }
    }
    const signedIn = access.details.signedIn ?? base.signedIn
    return {
      ...base,
      ...access.details,
      signedIn,
      canSignIn: access.canSignIn,
      canSignOut: access.canSignOut && signedIn === true,
    }
  }

  /** Starts a sign in, or a change of account when one is signed in already. */
  async startSignIn(provider: AgentProviderKey): Promise<AgentSignInState> {
    const binaryPath = await this.options.resolveBinary(provider)
    if (binaryPath === null) return this.options.flows.refuse(provider, 'sign_in_cli_missing')
    const driver = this.signInDriver(provider, binaryPath)
    if (driver === null) return this.options.flows.refuse(provider, 'sign_in_not_supported')
    return this.options.flows.start(provider, driver)
  }

  cancelSignIn(provider: AgentProviderKey, flowId: string): AgentSignInState {
    return this.options.flows.cancel(provider, flowId)
  }

  /** Cancels a running sign in, signs out with the CLI's own logout, then reports the account again. */
  async signOut(provider: AgentProviderKey): Promise<AgentAccount> {
    await this.options.flows.cancelRunning(provider)
    const binaryPath = await this.options.resolveBinary(provider)
    if (binaryPath === null) throw new Error('The CLI is not installed, so there is nothing to sign out of.')
    let succeeded = false
    try {
      succeeded = await this.runSignOut(provider, binaryPath)
    } catch (error) {
      log.warn('[agent-accounts] Sign out failed', { provider, error: error instanceof Error ? error.name : 'unknown' })
    }
    this.options.onAccountChanged(provider)
    const account = await this.get(provider)
    if (succeeded) return account
    return { ...account, notice: { code: 'sign_out_failed' } }
  }

  private async readAccess(
    provider: AgentProviderKey,
    binaryPath: string,
    probe: CLIProbeResult,
  ): Promise<ProviderAccess> {
    const run = this.options.runCommand
    if (provider === 'claude_code') {
      const details = await readClaudeAccount(run, binaryPath)
      if (!CAN_CAPTURE_CLAUDE_BROWSER_WITH_POSIX_SHELL) return { details: { ...details, notice: { code: 'account_sign_in_needs_terminal' } }, canSignIn: false, canSignOut: true }
      return { details, canSignIn: true, canSignOut: true }
    }
    if (provider === 'codex') {
      const details = await this.withCodexSession(binaryPath, readCodexAccount)
      return { details, canSignIn: true, canSignOut: true }
    }
    if (provider === 'opencode') {
      return { details: await readOpenCodeAccount(run, binaryPath, probe.version), canSignIn: false, canSignOut: false }
    }
    return { details: antigravityDetails(signedInFromProbe(probe)), canSignIn: false, canSignOut: false }
  }

  private signInDriver(provider: AgentProviderKey, binaryPath: string): SignInFlowDriver | null {
    if (provider === 'claude_code') {
      if (!CAN_CAPTURE_CLAUDE_BROWSER_WITH_POSIX_SHELL) return null
      return createCliLoginDriver({
        binaryPath,
        args: ['auth', 'login', '--claudeai'],
        env: claudeCliEnv(),
        captureBrowser: true,
        allowedHosts: CLAUDE_SIGN_IN_HOSTS,
        confirmSignedIn: async () => (await readClaudeAccount(this.options.runCommand, binaryPath)).signedIn === true,
      })
    }
    if (provider === 'codex') return createCodexLoginDriver(() => this.options.openCodexSession(binaryPath))
    return null
  }

  private async runSignOut(provider: AgentProviderKey, binaryPath: string): Promise<boolean> {
    if (provider === 'codex') {
      await this.withCodexSession(binaryPath, (session) => session.request('account/logout', {}, z.unknown()))
      return true
    }
    if (provider === 'opencode') throw new Error('OpenCode signs out per model provider, in a terminal.')
    if (provider === 'antigravity') throw new Error('Antigravity signs out in a terminal, with agy logout.')
    const result = await this.options.runCommand(binaryPath, ['auth', 'logout'], { timeoutMs: SIGN_OUT_TIMEOUT_MS, env: claudeCliEnv() })
    return result.exitCode === 0 && !result.timedOut
  }

  private async withCodexSession<T>(binaryPath: string, use: (session: CodexAccountSession) => Promise<T>): Promise<T> {
    const session = await this.options.openCodexSession(binaryPath)
    try {
      return await use(session)
    } finally {
      await session.close()
    }
  }
}
