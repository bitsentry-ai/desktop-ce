import { z } from 'zod'
import { AgentSignInError, type SignInFlowDriver } from './agent-sign-in-flows.js'
import { codexAccountReadSchema, type CodexAccountSession } from './codex-account-session.js'

const CODEX_SIGN_IN_HOSTS = ['openai.com', 'chatgpt.com'] as const

const loginStartSchema = z.object({ loginId: z.string(), authUrl: z.string() })
const loginCompletedSchema = z.object({
  loginId: z.string().nullish(),
  success: z.boolean(),
})

function stopped(): AgentSignInError {
  return new AgentSignInError('sign_in_failed', 'The sign in was stopped.')
}

class LoginCompletions {
  private readonly outcomes: { loginId: string | null; success: boolean }[] = []
  private waiter: { loginId: string; settle(success: boolean): void } | undefined

  constructor(private readonly session: CodexAccountSession) {
    session.onNotification((method, params) => this.record(method, params))
  }

  wait(loginId: string, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        reject(stopped())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.session.onClosed(() => {
        signal.removeEventListener('abort', onAbort)
        reject(new AgentSignInError('sign_in_failed', 'Codex stopped before the sign in finished. Nothing was changed.'))
      })
      this.waiter = {
        loginId,
        settle: (success) => {
          signal.removeEventListener('abort', onAbort)
          resolve(success)
        },
      }
      this.deliver()
    })
  }

  private record(method: string, params: unknown): void {
    if (method !== 'account/login/completed') return
    const parsed = loginCompletedSchema.safeParse(params)
    if (!parsed.success) return
    this.outcomes.push({ loginId: parsed.data.loginId ?? null, success: parsed.data.success })
    this.deliver()
  }

  private deliver(): void {
    const waiter = this.waiter
    if (waiter === undefined) return
    const outcome = this.outcomes.find((candidate) => candidate.loginId === null || candidate.loginId === waiter.loginId)
    if (outcome !== undefined) waiter.settle(outcome.success)
  }
}

/**
 * Signs in to ChatGPT through `codex app-server`: `account/login/start` gives
 * the page to open, `account/login/completed` ends it, and `account/read`
 * confirms. A flow cancelled before the login completed sends
 * `account/login/cancel`. The app-server is closed when the flow ends or stops.
 */
export function createCodexLoginDriver(openSession: () => Promise<CodexAccountSession>): SignInFlowDriver {
  return {
    allowedHosts: CODEX_SIGN_IN_HOSTS,
    async run(context) {
      const { signal } = context
      if (signal.aborted) throw stopped()
      const session = await openSession()
      const close = (): void => {
        void session.close()
      }
      let pendingLoginId: string | undefined
      try {
        if (signal.aborted) throw stopped()
        const completions = new LoginCompletions(session)
        const start = await session.request('account/login/start', { type: 'chatgpt' }, loginStartSchema)
        pendingLoginId = start.loginId
        const completed = completions.wait(start.loginId, signal)
        void completed.catch(() => undefined)
        await context.openSignInPage(start.authUrl)
        if (!(await completed)) throw new AgentSignInError('sign_in_failed', 'ChatGPT did not finish the sign in.')
        pendingLoginId = undefined
        context.verifying()
        signal.addEventListener('abort', close, { once: true })
        const account = await session.request('account/read', {}, codexAccountReadSchema)
        if (signal.aborted) throw stopped()
        if (account.account === null || account.account === undefined) {
          throw new AgentSignInError('sign_in_failed', 'Codex still reports no signed-in account.')
        }
      } catch (error) {
        if (signal.aborted && pendingLoginId !== undefined) {
          await session.request('account/login/cancel', { loginId: pendingLoginId }, z.unknown()).catch(() => undefined)
        }
        throw error
      } finally {
        signal.removeEventListener('abort', close)
        await session.close()
      }
    },
  }
}
