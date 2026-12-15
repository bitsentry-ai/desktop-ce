import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import type { AgentSignInState } from '@bitsentry-ce/core/features/agent-usage'
import type { JsonObject, JsonValue } from '@bitsentry-ce/core/shared/json'
import {
  AgentSignInError,
  AgentSignInFlows,
  normalizeSignInUrl,
  type SignInFlowDriver,
} from '@bitsentry-ce/coding-agents/accounts/agent-sign-in-flows'
import type { CodexAccountSession } from '@bitsentry-ce/coding-agents/accounts/codex-account-session'
import { createCliLoginDriver } from '@bitsentry-ce/coding-agents/accounts/createCliLoginDriver'
import { createCodexLoginDriver } from '@bitsentry-ce/coding-agents/accounts/createCodexLoginDriver'
import { setAgentProcessRuntimeForTesting } from '@bitsentry-ce/agent-providers/process'

const CLAUDE_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com']

describe('normalizeSignInUrl', () => {
  it('accepts https on a listed host or its subdomain', () => {
    expect(normalizeSignInUrl('https://claude.ai/oauth/authorize?code=true', CLAUDE_HOSTS)).toBe('https://claude.ai/oauth/authorize?code=true')
    expect(normalizeSignInUrl('https://platform.claude.com/oauth', CLAUDE_HOSTS)).toBe('https://platform.claude.com/oauth')
  })

  it('refuses http, other hosts, look-alike hosts, credentials and ports', () => {
    expect(normalizeSignInUrl('http://claude.ai/oauth', CLAUDE_HOSTS)).toBeNull()
    expect(normalizeSignInUrl('https://evil.example/claude.ai', CLAUDE_HOSTS)).toBeNull()
    expect(normalizeSignInUrl('https://notclaude.ai/oauth', CLAUDE_HOSTS)).toBeNull()
    expect(normalizeSignInUrl('https://claude.ai.evil.example/oauth', CLAUDE_HOSTS)).toBeNull()
    expect(normalizeSignInUrl('https://user:pass@claude.ai/oauth', CLAUDE_HOSTS)).toBeNull()
    expect(normalizeSignInUrl('https://claude.ai:8443/oauth', CLAUDE_HOSTS)).toBeNull()
    expect(normalizeSignInUrl('not a url', CLAUDE_HOSTS)).toBeNull()
  })

  it('refuses links with spaces or control characters, and links too long to be a sign-in page', () => {
    expect(normalizeSignInUrl('https://claude.ai/oauth?a=b c', CLAUDE_HOSTS)).toBeNull()
    expect(normalizeSignInUrl('https://claude.ai/oauth?a=\u0007', CLAUDE_HOSTS)).toBeNull()
    expect(normalizeSignInUrl('https://claude.ai/oauth\n', CLAUDE_HOSTS)).toBeNull()
    expect(normalizeSignInUrl(`https://claude.ai/oauth?state=${'x'.repeat(16_384)}`, CLAUDE_HOSTS)).toBeNull()
  })
})

function harness(timeoutMs?: number) {
  const states: AgentSignInState[] = []
  const opened: string[] = []
  const signedIn: string[] = []
  let ids = 0
  const flows = new AgentSignInFlows({
    publish: (state) => states.push(state),
    openExternal: (url) => {
      opened.push(url)
      return Promise.resolve()
    },
    onSignedIn: (provider) => signedIn.push(provider),
    createFlowId: () => {
      ids += 1
      return `flow-${String(ids)}`
    },
    timeoutMs,
  })
  return { flows, states, opened, signedIn }
}

function settled(states: AgentSignInState[]): Promise<AgentSignInState> {
  return new Promise((resolve) => {
    const check = (): void => {
      const last = states.at(-1)
      if (last !== undefined && ['succeeded', 'failed', 'cancelled'].includes(last.phase)) resolve(last)
      else setTimeout(check, 5)
    }
    check()
  })
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new AgentSignInError('sign_in_failed', 'stopped'))
    })
  })
}

describe('AgentSignInFlows', () => {
  it('opens the sign-in page and reports each step through to success', async () => {
    const { flows, states, opened, signedIn } = harness()
    const driver: SignInFlowDriver = {
      allowedHosts: CLAUDE_HOSTS,
      async run(context) {
        await context.openSignInPage('https://claude.ai/oauth/authorize')
        context.verifying()
      },
    }

    expect(flows.start('claude_code', driver)).toEqual({ provider: 'claude_code', flowId: 'flow-1', phase: 'starting' })
    await settled(states)

    expect(states.map((state) => state.phase)).toEqual(['starting', 'waiting', 'verifying', 'succeeded'])
    expect(states[1].url).toBe('https://claude.ai/oauth/authorize')
    expect(opened).toEqual(['https://claude.ai/oauth/authorize'])
    expect(signedIn).toEqual(['claude_code'])
  })

  it('refuses to open a page on a host the provider does not use', async () => {
    const { flows, states, opened } = harness()
    flows.start('claude_code', {
      allowedHosts: CLAUDE_HOSTS,
      run: (context) => context.openSignInPage('https://evil.example/login'),
    })

    expect(await settled(states)).toMatchObject({ phase: 'failed', notice: { code: 'sign_in_unexpected_url' } })
    expect(opened).toEqual([])
  })

  it('reports a failed CLI with a plain notice code', async () => {
    const { flows, states, signedIn } = harness()
    flows.start('codex', { allowedHosts: [], run: () => Promise.reject(new Error('exit 1')) })

    expect(await settled(states)).toMatchObject({ phase: 'failed', notice: { code: 'sign_in_failed' } })
    expect(signedIn).toEqual([])
  })

  it('returns the running flow when sign in is started twice', async () => {
    const { flows, states } = harness()
    let runs = 0
    const driver: SignInFlowDriver = {
      allowedHosts: [],
      run: (context) => {
        runs += 1
        return waitForAbort(context.signal)
      },
    }

    const first = flows.start('codex', driver)
    const second = flows.start('codex', driver)
    flows.cancel('codex', first.flowId)
    await settled(states)

    expect(second.flowId).toBe(first.flowId)
    expect(runs).toBe(1)
  })

  it('stops the driver on cancel and returns the cancelled state', async () => {
    const { flows, states, signedIn } = harness()
    let aborted = false
    const flow = flows.start('codex', {
      allowedHosts: [],
      run: (context) => {
        context.signal.addEventListener('abort', () => {
          aborted = true
        })
        return waitForAbort(context.signal)
      },
    })

    expect(flows.cancel('codex', flow.flowId)).toEqual({ provider: 'codex', flowId: flow.flowId, phase: 'cancelled' })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(aborted).toBe(true)
    expect(states.map((state) => state.phase)).toEqual(['starting', 'cancelled'])
    expect(signedIn).toEqual([])
    expect(flows.cancel('codex', flow.flowId).phase).toBe('cancelled')
    expect(() => flows.cancel('codex', 'flow-unknown')).toThrow('No sign in with that id')
  })

  it('times out a flow that never finishes', async () => {
    const { flows, states } = harness(20)
    flows.start('codex', { allowedHosts: [], run: (context) => waitForAbort(context.signal) })

    expect(await settled(states)).toMatchObject({ phase: 'failed', notice: { code: 'sign_in_timed_out' } })
  })

  it('refuses a sign in started once the app began to quit', async () => {
    const { flows } = harness()
    let runs = 0
    const quitting = flows.destroy()

    const state = flows.start('codex', {
      allowedHosts: [],
      run: () => {
        runs += 1
        return Promise.resolve()
      },
    })
    await quitting

    expect(state).toMatchObject({ phase: 'failed', notice: { code: 'sign_in_failed' } })
    expect(runs).toBe(0)
  })

  it('cancels the running flow of one provider and waits for it to stop', async () => {
    const { flows, states } = harness()
    let stopped = false
    flows.start('claude_code', {
      allowedHosts: [],
      run: async (context) => {
        await waitForAbort(context.signal).catch(() => {
          stopped = true
        })
      },
    })

    await flows.cancelRunning('claude_code')

    expect(stopped).toBe(true)
    expect(states.at(-1)).toMatchObject({ provider: 'claude_code', phase: 'cancelled' })
  })

  it('ends every flow on app quit', async () => {
    const { flows, states } = harness()
    flows.start('codex', { allowedHosts: [], run: (context) => waitForAbort(context.signal) })
    flows.start('antigravity', { allowedHosts: [], run: (context) => waitForAbort(context.signal) })

    await flows.destroy()

    expect(states.filter((state) => state.phase === 'cancelled').map((state) => state.provider)).toEqual(['codex', 'antigravity'])
  })
})

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function useFakeCli(script: string) {
  const pids: number[] = []
  const envs: NodeJS.ProcessEnv[] = []
  setAgentProcessRuntimeForTesting({
    spawn: ((_command: string, _args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      envs.push({ ...options.env })
      const child = spawn(process.execPath, ['-e', script], options)
      if (child.pid !== undefined) pids.push(child.pid)
      return child
    }) as typeof spawn,
  })
  return { pids, envs }
}

const callBrowser = (url: string): string => `require('child_process').execFileSync(process.env.BROWSER, [${JSON.stringify(url)}])`

describe('createCliLoginDriver', () => {
  afterEach(() => {
    setAgentProcessRuntimeForTesting({})
  })

  it('opens the link the CLI prints and succeeds once the CLI exits and confirms', async () => {
    useFakeCli("console.log('Open \\u001b[1mhttps://claude.ai/oauth/authorize?state=x\\u001b[0m to continue'); setTimeout(() => process.exit(0), 50)")
    const { flows, states, opened } = harness()
    flows.start('claude_code', createCliLoginDriver({
      binaryPath: 'claude',
      args: ['auth', 'login'],
      allowedHosts: CLAUDE_HOSTS,
      confirmSignedIn: () => Promise.resolve(true),
    }))

    expect(await settled(states)).toMatchObject({ phase: 'succeeded' })
    expect(opened).toEqual(['https://claude.ai/oauth/authorize?state=x'])
  })

  it('fails when the CLI exits cleanly but still reports no account', async () => {
    useFakeCli('process.exit(0)')
    const { flows, states } = harness()
    flows.start('claude_code', createCliLoginDriver({
      binaryPath: 'claude',
      args: [],
      allowedHosts: CLAUDE_HOSTS,
      confirmSignedIn: () => Promise.resolve(false),
    }))

    expect(await settled(states)).toMatchObject({ phase: 'failed', notice: { code: 'sign_in_failed' } })
  })

  it('kills the CLI process group on cancel', async () => {
    const fake = useFakeCli("require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log('https://claude.ai/oauth'); setInterval(() => {}, 1000)")
    const { flows, states } = harness()
    const flow = flows.start('claude_code', createCliLoginDriver({
      binaryPath: 'claude',
      args: [],
      allowedHosts: CLAUDE_HOSTS,
      confirmSignedIn: () => Promise.resolve(true),
    }))
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (states.some((state) => state.phase === 'waiting')) resolve()
        else setTimeout(check, 10)
      }
      check()
    })
    const [pid] = fake.pids

    flows.cancel('claude_code', flow.flowId)
    await flows.destroy()
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(isAlive(pid)).toBe(false)
    expect(() => process.kill(-pid, 0)).toThrow()
  })

  it('fails without changing anything when the CLI exits before it shows a sign-in page', async () => {
    useFakeCli("console.log('Already signed in as someone'); process.exit(0)")
    const { flows, states, signedIn } = harness()
    flows.start('claude_code', createCliLoginDriver({
      binaryPath: 'claude',
      args: [],
      allowedHosts: CLAUDE_HOSTS,
      confirmSignedIn: () => Promise.resolve(true),
    }))

    expect(await settled(states)).toMatchObject({ phase: 'failed', notice: { code: 'sign_in_failed' } })
    expect(signedIn).toEqual([])
  })

  it('skips local and other links the CLI prints first, and the punctuation after a link', async () => {
    useFakeCli("console.log('Listening on http://localhost:54545/callback'); console.log('Docs: https://docs.example.com/login.'); console.log('Open https://claude.ai/oauth/authorize?state=x).'); setTimeout(() => process.exit(0), 50)")
    const { flows, states, opened } = harness()
    flows.start('claude_code', createCliLoginDriver({
      binaryPath: 'claude',
      args: [],
      allowedHosts: CLAUDE_HOSTS,
      confirmSignedIn: () => Promise.resolve(true),
    }))

    expect(await settled(states)).toMatchObject({ phase: 'succeeded' })
    expect(opened).toEqual(['https://claude.ai/oauth/authorize?state=x'])
  })

  it('opens the page the CLI hands to its browser instead of the link it prints, and cleans up after', async () => {
    const authorize = 'https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback'
    const fake = useFakeCli(`console.log('Or paste https://claude.ai/oauth/code'); ${callBrowser(authorize)}; setTimeout(() => process.exit(0), 400)`)
    const { flows, states, opened } = harness()
    flows.start('claude_code', createCliLoginDriver({
      binaryPath: 'claude',
      args: [],
      allowedHosts: CLAUDE_HOSTS,
      captureBrowser: true,
      env: { CLAUDE_CONFIG_DIR: '/made/up/claude' },
      confirmSignedIn: () => Promise.resolve(true),
    }))

    expect(await settled(states)).toMatchObject({ phase: 'succeeded' })
    expect(opened).toEqual([authorize])
    expect(fake.envs[0].CLAUDE_CONFIG_DIR).toBe('/made/up/claude')
    expect(existsSync(path.dirname(fake.envs[0].BROWSER ?? '/'))).toBe(false)
  })

  it('never starts the CLI for a sign in that was already stopped', async () => {
    const fake = useFakeCli('setInterval(() => {}, 1000)')
    const driver = createCliLoginDriver({ binaryPath: 'claude', args: [], allowedHosts: CLAUDE_HOSTS, confirmSignedIn: () => Promise.resolve(true) })

    await expect(driver.run({ signal: AbortSignal.abort(), openSignInPage: () => Promise.resolve(), verifying: () => {} })).rejects.toThrow()
    expect(fake.pids).toEqual([])
  })

  it('never starts the CLI, and leaves no folder behind, when the sign in stops while it gets ready', async () => {
    const fake = useFakeCli('setInterval(() => {}, 1000)')
    const signInFolders = async (): Promise<string[]> => (await readdir(os.tmpdir())).filter((name) => name.startsWith('bitsentry-sign-in-'))
    const before = new Set(await signInFolders())
    const driver = createCliLoginDriver({ binaryPath: 'claude', args: [], allowedHosts: CLAUDE_HOSTS, captureBrowser: true, confirmSignedIn: () => Promise.resolve(true) })
    const controller = new AbortController()

    const running = driver.run({ signal: controller.signal, openSignInPage: () => Promise.resolve(), verifying: () => {} })
    controller.abort()

    await expect(running).rejects.toThrow()
    expect(fake.pids).toEqual([])
    expect((await signInFolders()).filter((name) => !before.has(name))).toEqual([])
  })

  it('fails when the sign-in page could not be opened, even if the CLI already exited', async () => {
    useFakeCli("console.log('Open https://claude.ai/oauth/authorize?state=x'); setTimeout(() => process.exit(0), 20)")
    let checked = false
    const driver = createCliLoginDriver({
      binaryPath: 'claude',
      args: [],
      allowedHosts: CLAUDE_HOSTS,
      confirmSignedIn: () => {
        checked = true
        return Promise.resolve(true)
      },
    })
    const openSignInPage = (): Promise<void> => new Promise((_resolve, reject) => {
      setTimeout(() => reject(new AgentSignInError('sign_in_unexpected_url', 'refused')), 300)
    })

    await expect(driver.run({ signal: new AbortController().signal, openSignInPage, verifying: () => {} })).rejects.toMatchObject({ code: 'sign_in_unexpected_url' })
    expect(checked).toBe(false)
  })

  it('kills the CLI when its link points somewhere else', async () => {
    const fake = useFakeCli(`${callBrowser('https://evil.example/login')}; setInterval(() => {}, 1000)`)
    const { flows, states } = harness()
    flows.start('claude_code', createCliLoginDriver({
      binaryPath: 'claude',
      args: [],
      allowedHosts: CLAUDE_HOSTS,
      captureBrowser: true,
      confirmSignedIn: () => Promise.resolve(true),
    }))

    expect(await settled(states)).toMatchObject({ phase: 'failed', notice: { code: 'sign_in_unexpected_url' } })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(isAlive(fake.pids[0])).toBe(false)
  })
})

function fakeAppServer(responses: Record<string, JsonValue>, options: { hang?: string[]; beforeReply?: (method: string) => void } = {}) {
  const calls: string[] = []
  const listeners: ((method: string, params: unknown) => void)[] = []
  const closedListeners: (() => void)[] = []
  let closed = false
  const notify = (method: string, params: JsonValue): void => {
    for (const listener of listeners) listener(method, params)
  }
  const session: CodexAccountSession = {
    request<T>(method: string, _params: JsonObject, schema: z.ZodType<T>) {
      calls.push(method)
      if (options.hang?.includes(method) === true) {
        return new Promise<T>((_resolve, reject) => {
          closedListeners.push(() => reject(new Error('closed')))
        })
      }
      if (!(method in responses)) return Promise.reject(new Error(`unexpected ${method}`))
      options.beforeReply?.(method)
      return Promise.resolve(schema.parse(responses[method]))
    },
    onNotification: (listener) => {
      listeners.push(listener)
    },
    onClosed: (listener) => {
      closedListeners.push(listener)
    },
    close: () => {
      if (!closed) {
        closed = true
        for (const listener of closedListeners) listener()
      }
      return Promise.resolve()
    },
  }
  return { session, calls, isClosed: () => closed, notify }
}

describe('createCodexLoginDriver', () => {
  const start = { loginId: 'login-1', authUrl: 'https://auth.openai.com/oauth/authorize?client=codex' }

  it('opens the ChatGPT page and succeeds when the app-server reports the login complete', async () => {
    const server = fakeAppServer({ 'account/login/start': start, 'account/read': { account: { type: 'chatgpt' } } })
    const { flows, states, opened } = harness()
    flows.start('codex', createCodexLoginDriver(() => Promise.resolve(server.session)))
    await new Promise((resolve) => setTimeout(resolve, 10))

    server.notify('account/login/completed', { loginId: 'login-1', success: true })

    expect(await settled(states)).toMatchObject({ phase: 'succeeded' })
    expect(opened).toEqual([start.authUrl])
    expect(server.calls).toEqual(['account/login/start', 'account/read'])
    expect(server.isClosed()).toBe(true)
  })

  it('fails when the app-server reports the login failed', async () => {
    const server = fakeAppServer({ 'account/login/start': start })
    const { flows, states } = harness()
    flows.start('codex', createCodexLoginDriver(() => Promise.resolve(server.session)))
    await new Promise((resolve) => setTimeout(resolve, 10))

    server.notify('account/login/completed', { loginId: 'other-login', success: true })
    server.notify('account/login/completed', { loginId: 'login-1', success: false })

    expect(await settled(states)).toMatchObject({ phase: 'failed', notice: { code: 'sign_in_failed' } })
  })

  it('cancels the login on the app-server when the flow is cancelled', async () => {
    const server = fakeAppServer({ 'account/login/start': start, 'account/login/cancel': {} })
    const { flows } = harness()
    const flow = flows.start('codex', createCodexLoginDriver(() => Promise.resolve(server.session)))
    await new Promise((resolve) => setTimeout(resolve, 10))

    flows.cancel('codex', flow.flowId)
    await flows.destroy()
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(server.calls).toEqual(['account/login/start', 'account/login/cancel'])
    expect(server.isClosed()).toBe(true)
  })

  it('sees a completion that arrives before the login start answer', async () => {
    const server = fakeAppServer(
      { 'account/login/start': start, 'account/read': { account: { type: 'chatgpt' } } },
      {
        beforeReply: (method) => {
          if (method === 'account/login/start') server.notify('account/login/completed', { loginId: 'login-1', success: true })
        },
      },
    )
    const { flows, states } = harness()
    flows.start('codex', createCodexLoginDriver(() => Promise.resolve(server.session)))

    expect(await settled(states)).toMatchObject({ phase: 'succeeded' })
  })

  it('fails at once when the app-server stops while waiting for the browser', async () => {
    const server = fakeAppServer({ 'account/login/start': start })
    const { flows, states } = harness()
    flows.start('codex', createCodexLoginDriver(() => Promise.resolve(server.session)))
    await new Promise((resolve) => setTimeout(resolve, 10))

    await server.session.close()

    expect(await settled(states)).toMatchObject({ phase: 'failed', notice: { code: 'sign_in_failed' } })
  })

  it('asks nothing of an app-server that started after the sign in was cancelled', async () => {
    const server = fakeAppServer({ 'account/login/start': start })
    let startServer: () => void = () => {}
    const { flows } = harness()
    const flow = flows.start('codex', createCodexLoginDriver(() => new Promise((resolve) => {
      startServer = () => resolve(server.session)
    })))
    await new Promise((resolve) => setTimeout(resolve, 10))

    flows.cancel('codex', flow.flowId)
    startServer()
    await flows.destroy()

    expect(server.calls).toEqual([])
    expect(server.isClosed()).toBe(true)
  })

  it('does not cancel a login that already completed when the check is stopped', async () => {
    const server = fakeAppServer({ 'account/login/start': start, 'account/login/cancel': {} }, { hang: ['account/read'] })
    const { flows, states } = harness()
    const flow = flows.start('codex', createCodexLoginDriver(() => Promise.resolve(server.session)))
    await new Promise((resolve) => setTimeout(resolve, 10))
    server.notify('account/login/completed', { loginId: 'login-1', success: true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(states.at(-1)?.phase).toBe('verifying')

    flows.cancel('codex', flow.flowId)
    await flows.destroy()

    expect(server.calls).toEqual(['account/login/start', 'account/read'])
    expect(server.isClosed()).toBe(true)
  })
})
