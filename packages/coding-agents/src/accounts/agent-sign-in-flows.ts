import { randomUUID } from 'crypto'
import type {
  AgentNoticeCode,
  AgentProviderKey,
  AgentSignInState,
} from '@bitsentry-ce/core/features/agent-usage'
import { codingAgentsLogger as log } from '../logger.js'

/** A sign-in step failed for a reason the user can act on. */
export class AgentSignInError extends Error {
  readonly code: AgentNoticeCode

  constructor(code: AgentNoticeCode, message: string) {
    super(message)
    this.name = 'AgentSignInError'
    this.code = code
  }
}

export interface SignInFlowContext {
  /** Aborts when the flow is cancelled, times out or the app quits. The driver must stop its process. */
  signal: AbortSignal
  /** Checks the sign-in page against the provider's hosts, opens it in the browser and tells the UI. */
  openSignInPage(url: string, userCode?: string): Promise<void>
  /** Tells the UI the CLI finished and the app is checking the result. */
  verifying(): void
}

/** Runs one provider's sign in. Resolves once the CLI reports the account signed in. */
export interface SignInFlowDriver {
  allowedHosts: readonly string[]
  run(context: SignInFlowContext): Promise<void>
}

export interface AgentSignInFlowsOptions {
  publish(state: AgentSignInState): void
  openExternal(url: string): Promise<void>
  onSignedIn(provider: AgentProviderKey): void
  timeoutMs?: number
  createFlowId?: () => string
}

interface ActiveFlow {
  state: AgentSignInState
  controller: AbortController
  timer: ReturnType<typeof setTimeout>
}

const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const MAX_SIGN_IN_URL_LENGTH = 16_384

function hasSpaceOrControl(url: string): boolean {
  for (const character of url) {
    const code = character.charCodeAt(0)
    if (code <= 0x20 || code === 0x7f || /\s/.test(character)) return true
  }
  return false
}

/**
 * The normalised sign-in page when `url` is https on one of `hosts` or a
 * subdomain of one, with no credentials, port, spaces or control characters
 * and at most 16 KB long; otherwise null. Sign-in pages from a CLI are opened
 * only then.
 */
export function normalizeSignInUrl(url: string, hosts: readonly string[]): string | null {
  if (url.length > MAX_SIGN_IN_URL_LENGTH || hasSpaceOrControl(url)) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return null
  }
  const hostname = parsed.hostname.toLowerCase()
  if (!hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))) return null
  return parsed.href
}

/** One sign-in flow per provider at a time, each ended by success, failure, cancel, timeout or app quit. */
export class AgentSignInFlows {
  private readonly flows = new Map<AgentProviderKey, ActiveFlow>()
  private readonly finished = new Map<AgentProviderKey, AgentSignInState>()
  private readonly drivers = new Map<AgentProviderKey, Set<Promise<void>>>()
  private readonly options: AgentSignInFlowsOptions
  private destroyed = false

  constructor(options: AgentSignInFlowsOptions) {
    this.options = options
  }

  /** Starts a flow, or returns the provider's running flow unchanged. Refuses once the app began to quit. */
  start(provider: AgentProviderKey, driver: SignInFlowDriver): AgentSignInState {
    const running = this.flows.get(provider)
    if (running !== undefined) return running.state
    if (this.destroyed) return this.refuse(provider, 'sign_in_failed')

    const flowId = (this.options.createFlowId ?? randomUUID)()
    const controller = new AbortController()
    const timer = setTimeout(() => {
      this.finish(provider, flowId, 'failed', 'sign_in_timed_out')
    }, this.options.timeoutMs ?? SIGN_IN_TIMEOUT_MS)
    const flow: ActiveFlow = {
      state: { provider, flowId, phase: 'starting' },
      controller,
      timer,
    }
    const started = flow.state
    this.flows.set(provider, flow)
    this.options.publish(started)
    const runs = this.drivers.get(provider) ?? new Set<Promise<void>>()
    this.drivers.set(provider, runs)
    const driverRun = this.run(provider, flowId, driver, controller.signal).finally(() => runs.delete(driverRun))
    runs.add(driverRun)
    return started
  }

  /** Reports a sign in that could not start, unless a flow is already running. */
  refuse(provider: AgentProviderKey, code: AgentNoticeCode): AgentSignInState {
    const running = this.flows.get(provider)
    if (running !== undefined) return running.state
    const state: AgentSignInState = {
      provider,
      flowId: (this.options.createFlowId ?? randomUUID)(),
      phase: 'failed',
      notice: { code },
    }
    this.finished.set(provider, state)
    this.options.publish(state)
    return state
  }

  /**
   * Cancels the provider's flow named by `flowId` and returns its final state.
   * A flow that already ended returns how it ended. Throws for an unknown flow.
   */
  cancel(provider: AgentProviderKey, flowId: string): AgentSignInState {
    this.finish(provider, flowId, 'cancelled')
    const state = this.finished.get(provider)
    if (state?.flowId !== flowId) throw new Error('No sign in with that id was started for this provider.')
    return state
  }

  /** Cancels the provider's running flow, if any, and waits for its process to stop. */
  async cancelRunning(provider: AgentProviderKey): Promise<void> {
    const flow = this.flows.get(provider)
    if (flow !== undefined) this.finish(provider, flow.state.flowId, 'cancelled')
    await Promise.all([...(this.drivers.get(provider) ?? [])])
  }

  /** Ends every flow and waits for their processes to stop, including flows cancelled earlier. Call on app quit. */
  async destroy(): Promise<void> {
    this.destroyed = true
    for (const [provider, flow] of [...this.flows]) this.finish(provider, flow.state.flowId, 'cancelled')
    await Promise.all([...this.drivers.values()].flatMap((runs) => [...runs]))
  }

  private async run(
    provider: AgentProviderKey,
    flowId: string,
    driver: SignInFlowDriver,
    signal: AbortSignal,
  ): Promise<void> {
    const context: SignInFlowContext = {
      signal,
      openSignInPage: async (url, userCode) => {
        if (signal.aborted) throw new AgentSignInError('sign_in_failed', 'The sign in was stopped.')
        const page = normalizeSignInUrl(url, driver.allowedHosts)
        if (page === null) {
          throw new AgentSignInError('sign_in_unexpected_url', 'The sign-in page is not on a host this provider uses.')
        }
        this.update(provider, flowId, userCode === undefined ? { phase: 'waiting', url: page } : { phase: 'waiting', url: page, userCode })
        await this.options.openExternal(page)
      },
      verifying: () => {
        this.update(provider, flowId, { phase: 'verifying' })
      },
    }
    try {
      await driver.run(context)
      if (this.finish(provider, flowId, 'succeeded')) this.options.onSignedIn(provider)
    } catch (error) {
      const code = error instanceof AgentSignInError ? error.code : 'sign_in_failed'
      if (this.flows.get(provider)?.state.flowId === flowId) {
        log.warn('[agent-accounts] Sign in failed', { provider, code })
      }
      this.finish(provider, flowId, 'failed', code)
    }
  }

  private update(provider: AgentProviderKey, flowId: string, patch: Pick<AgentSignInState, 'phase' | 'url' | 'userCode'>): void {
    const flow = this.flows.get(provider)
    if (flow === undefined || flow.state.flowId !== flowId) return
    flow.state = { provider, flowId, ...patch }
    this.options.publish(flow.state)
  }

  private finish(
    provider: AgentProviderKey,
    flowId: string,
    phase: 'succeeded' | 'failed' | 'cancelled',
    code?: AgentNoticeCode,
  ): boolean {
    const flow = this.flows.get(provider)
    if (flow === undefined || flow.state.flowId !== flowId) return false
    this.flows.delete(provider)
    clearTimeout(flow.timer)
    flow.controller.abort()
    const state: AgentSignInState = code === undefined ? { provider, flowId, phase } : { provider, flowId, phase, notice: { code } }
    this.finished.set(provider, state)
    this.options.publish(state)
    return true
  }
}
