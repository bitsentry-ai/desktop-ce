import { describe, expect, it } from 'vitest'
import type { z } from 'zod'
import {
  AGENT_USAGE_IPC_CHANNELS,
  type AgentAccount,
  type AgentProviderKey,
  type AgentSignInState,
  type AgentUsageAccess,
  type AgentUsageSummary,
} from '@bitsentry-ce/core/features/agent-usage'
import type { JsonObject, JsonValue } from '@bitsentry-ce/core/shared/json'
import { AgentAccountsService } from '@bitsentry-ce/coding-agents/accounts/agent-accounts.service'
import type { RunAgentCliCommand } from '@bitsentry-ce/coding-agents/accounts/agent-account-details'
import { agentCliEnv, claudeCliEnv } from '@bitsentry-ce/coding-agents/accounts/agent-cli-env'
import { AgentSignInFlows } from '@bitsentry-ce/coding-agents/accounts/agent-sign-in-flows'
import type { CodexAccountSession } from '@bitsentry-ce/coding-agents/accounts/codex-account-session'
import {
  registerAgentUsageHandlers,
  unregisterAgentUsageHandlers,
  type AgentUsageHandlerServices,
  type AgentUsageIpcMain,
  type AgentUsageIpcResult,
} from '@bitsentry-ce/coding-agents/usage/agent-usage.handlers'
import type { CLIProbeResult } from '@bitsentry-ce/coding-agents/types'

const FAKE_EMAIL = 'person@example.com'

const authenticated: CLIProbeResult = { installed: true, version: '1.2.3', auth: { status: 'authenticated' }, status: 'ready' }

function commandRunner(outputs: Record<string, string>, calls: string[][] = []): RunAgentCliCommand {
  return (binaryPath, args) => {
    calls.push([binaryPath, ...args])
    const stdout = outputs[args.join(' ')]
    if (stdout === undefined) return Promise.reject(new Error(`unexpected ${args.join(' ')}`))
    return Promise.resolve({ stdout, stderr: '', exitCode: 0, timedOut: false })
  }
}

function codexSession(responses: Record<string, JsonValue>, calls: string[] = []): CodexAccountSession {
  return {
    request<T>(method: string, _params: JsonObject, schema: z.ZodType<T>) {
      calls.push(method)
      if (!(method in responses)) return Promise.reject(new Error(`unexpected ${method}`))
      return Promise.resolve(schema.parse(responses[method]))
    },
    onNotification: () => {},
    onClosed: () => {},
    close: () => Promise.resolve(),
  }
}

function accounts(options: {
  run?: RunAgentCliCommand
  session?: CodexAccountSession
  probe?: CLIProbeResult | (() => Promise<CLIProbeResult>)
  binary?: string | null
  changed?: AgentProviderKey[]
  flows?: AgentSignInFlows
}) {
  const probe = options.probe
  return new AgentAccountsService({
    probe: () => (typeof probe === 'function' ? probe() : Promise.resolve(probe ?? authenticated)),
    resolveBinary: () => Promise.resolve(options.binary === undefined ? '/usr/local/bin/cli' : options.binary),
    runCommand: options.run ?? commandRunner({}),
    openCodexSession: () => Promise.resolve(options.session ?? codexSession({})),
    flows: options.flows ?? new AgentSignInFlows({ publish: () => {}, openExternal: () => Promise.resolve(), onSignedIn: () => {} }),
    onAccountChanged: (provider) => options.changed?.push(provider),
  })
}

describe('AgentAccountsService.get', () => {
  it('reports the Claude Code account from auth status, with its plan name', async () => {
    const run = commandRunner({
      'auth status --json': JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: FAKE_EMAIL, subscriptionType: 'max', planTier: 'max_20x' }),
    })

    await expect(accounts({ run }).get('claude_code')).resolves.toEqual({
      provider: 'claude_code',
      installed: true,
      version: '1.2.3',
      signedIn: true,
      method: 'subscription',
      email: FAKE_EMAIL,
      plan: 'Claude Max 20x',
      canSignIn: true,
      canSignOut: true,
    })
  })

  it('reports a signed-out Claude Code that can sign in but not out', async () => {
    const run = commandRunner({ 'auth status --json': JSON.stringify({ loggedIn: false }) })

    await expect(accounts({ run }).get('claude_code')).resolves.toMatchObject({ signedIn: false, canSignIn: true, canSignOut: false })
  })

  it('reads the Codex account from the app-server', async () => {
    const session = codexSession({ 'account/read': { account: { type: 'chatgpt', email: FAKE_EMAIL, planType: 'plus' } } })

    await expect(accounts({ session }).get('codex')).resolves.toMatchObject({
      signedIn: true,
      method: 'subscription',
      email: FAKE_EMAIL,
      plan: 'ChatGPT Plus',
    })
  })

  it('counts connected OpenCode providers and offers no sign in', async () => {
    const run = commandRunner({
      'auth list --format json --standalone': JSON.stringify([
        { id: 'openai', name: 'OpenAI', connections: [{ type: 'oauth', id: 'c1', label: 'x', method: 'oauth' }] },
        { id: 'anthropic', name: 'Anthropic', connections: [] },
      ]),
    })

    await expect(accounts({ run, probe: { ...authenticated, version: '2.6.7' } }).get('opencode')).resolves.toMatchObject({
      signedIn: true,
      canSignIn: false,
      canSignOut: false,
      notice: { code: 'account_providers_connected', count: 1 },
    })
  })

  it('reports Antigravity from its probe, and says to sign in from a terminal only when it is signed out', async () => {
    const calls: string[][] = []
    const signedOut: CLIProbeResult = { installed: true, version: '1.5.30', auth: { status: 'unauthenticated' }, status: 'error' }
    const unknown: CLIProbeResult = { installed: true, version: '1.5.30', auth: { status: 'unknown' }, status: 'warning' }

    await expect(accounts({ run: commandRunner({}, calls) }).get('antigravity')).resolves.toEqual({
      provider: 'antigravity',
      installed: true,
      version: '1.2.3',
      signedIn: true,
      canSignIn: false,
      canSignOut: false,
    })
    await expect(accounts({ probe: signedOut }).get('antigravity')).resolves.toMatchObject({
      signedIn: false,
      canSignIn: false,
      notice: { code: 'account_sign_in_needs_terminal' },
    })
    await expect(accounts({ probe: unknown }).get('antigravity')).resolves.toMatchObject({
      signedIn: null,
      notice: { code: 'account_status_unknown' },
    })
    expect(calls).toEqual([])
  })

  it('reports an unknown status instead of failing when the CLI answers with something else', async () => {
    const run = commandRunner({ 'auth status --json': 'not json' })

    await expect(accounts({ run }).get('claude_code')).resolves.toMatchObject({ signedIn: true, notice: { code: 'account_status_unknown' } })
  })

  it('reports a CLI that is not installed without running it', async () => {
    const calls: string[][] = []
    const probe: CLIProbeResult = { installed: false, version: null, auth: { status: 'unknown' }, status: 'error' }

    await expect(accounts({ run: commandRunner({}, calls), probe }).get('claude_code')).resolves.toEqual({
      provider: 'claude_code',
      installed: false,
      version: null,
      signedIn: null,
      canSignIn: false,
      canSignOut: false,
    })
    expect(calls).toEqual([])
  })
})

describe('AgentAccountsService.get, more than once', () => {
  it('shares one probe between overlapping reads of the same CLI', async () => {
    let probes = 0
    const run = commandRunner({ 'auth status --json': JSON.stringify({ loggedIn: false }) })
    const service = accounts({
      run,
      probe: () => {
        probes += 1
        return new Promise((resolve) => setTimeout(() => resolve(authenticated), 10))
      },
    })

    await Promise.all([service.get('claude_code'), service.get('claude_code'), service.reprobe('claude_code')])

    expect(probes).toBe(1)
  })
})

describe('agent CLI environment', () => {
  const base = { PATH: '/bin', HOME: '/home/someone', CLAUDE_CONFIG_DIR: '/made/up/claude', CODEX_HOME: '/made/up/codex', ANTHROPIC_API_KEY: 'not-a-real-key', SOME_SECRET: 'x' }

  it('keeps the folders Claude Code and Codex sign in from, and nothing private', () => {
    expect(agentCliEnv(base)).toMatchObject({ CLAUDE_CONFIG_DIR: '/made/up/claude', CODEX_HOME: '/made/up/codex', PATH: '/bin' })
    expect(agentCliEnv(base).SOME_SECRET).toBeUndefined()
    expect(claudeCliEnv(base)).toMatchObject({ CLAUDE_CONFIG_DIR: '/made/up/claude' })
    expect(claudeCliEnv(base).ANTHROPIC_API_KEY).toBeUndefined()
  })

  it('finds those folders on Windows whatever the case of their names', () => {
    const windows = { Path: 'C:\\bin', claude_config_dir: 'D:\\claude', Codex_Home: 'D:\\codex' }

    expect(agentCliEnv(windows, 'win32')).toMatchObject({ CLAUDE_CONFIG_DIR: 'D:\\claude', CODEX_HOME: 'D:\\codex' })
    expect(claudeCliEnv(windows, 'win32')).toMatchObject({ CLAUDE_CONFIG_DIR: 'D:\\claude' })
    expect(agentCliEnv(windows, 'linux').CLAUDE_CONFIG_DIR).toBeUndefined()
  })
})

describe('AgentAccountsService sign in and out', () => {
  it('cancels a running sign in before it signs out', async () => {
    const states: AgentSignInState[] = []
    const flows = new AgentSignInFlows({ publish: (state) => states.push(state), openExternal: () => Promise.resolve(), onSignedIn: () => {} })
    let stopped = false
    flows.start('claude_code', {
      allowedHosts: [],
      run: (context) => new Promise((_resolve, reject) => {
        context.signal.addEventListener('abort', () => {
          stopped = true
          reject(new Error('stopped'))
        })
      }),
    })
    const run = commandRunner({ 'auth logout': '', 'auth status --json': JSON.stringify({ loggedIn: false }) })

    await accounts({ run, flows }).signOut('claude_code')

    expect(stopped).toBe(true)
    expect(states.at(-1)).toMatchObject({ provider: 'claude_code', phase: 'cancelled' })
  })

  it('says OpenCode and Antigravity sign out in a terminal, without running a logout', async () => {
    const calls: string[][] = []
    const run = commandRunner({ 'auth list': '└  0 credentials' }, calls)

    await expect(accounts({ run }).signOut('opencode')).resolves.toMatchObject({ notice: { code: 'sign_out_failed' } })
    await expect(accounts({ run }).signOut('antigravity')).resolves.toMatchObject({ notice: { code: 'sign_out_failed' } })
    expect(calls.map((call) => call.slice(1).join(' '))).toEqual(['auth list'])
  })

  it('refuses a sign in for OpenCode, Antigravity and a CLI that is not installed', async () => {
    await expect(accounts({}).startSignIn('opencode')).resolves.toMatchObject({ phase: 'failed', notice: { code: 'sign_in_not_supported' } })
    await expect(accounts({}).startSignIn('antigravity')).resolves.toMatchObject({ phase: 'failed', notice: { code: 'sign_in_not_supported' } })
    await expect(accounts({ binary: null }).startSignIn('codex')).resolves.toMatchObject({ phase: 'failed', notice: { code: 'sign_in_cli_missing' } })
  })

  it('signs out with the CLI logout and drops cached limits', async () => {
    const calls: string[][] = []
    const changed: AgentProviderKey[] = []
    const run = commandRunner({ 'auth logout': '', 'auth status --json': JSON.stringify({ loggedIn: false }) }, calls)

    const account = await accounts({ run, changed }).signOut('claude_code')

    expect(calls.map((call) => call.slice(1).join(' '))).toEqual(['auth logout', 'auth status --json'])
    expect(changed).toEqual(['claude_code'])
    expect(account.signedIn).toBe(false)
    expect(account.notice).toBeUndefined()
  })

  it('signs Codex out through the app-server', async () => {
    const calls: string[] = []
    const session = codexSession({ 'account/logout': {}, 'account/read': { account: null } }, calls)

    await accounts({ session }).signOut('codex')

    expect(calls).toEqual(['account/logout', 'account/read'])
  })

  it('says so when the CLI logout fails', async () => {
    const run: RunAgentCliCommand = (_binary, args) =>
      Promise.resolve({ stdout: args[0] === 'auth' && args[1] === 'status' ? '{"loggedIn":true}' : '', stderr: '', exitCode: args[1] === 'logout' ? 1 : 0, timedOut: false })

    await expect(accounts({ run }).signOut('claude_code')).resolves.toMatchObject({ notice: { code: 'sign_out_failed' } })
  })
})

function fakeIpcMain() {
  const handlers = new Map<string, Parameters<AgentUsageIpcMain['handle']>[1]>()
  const ipcMain: AgentUsageIpcMain = {
    handle: (channel, listener) => {
      handlers.set(channel, listener)
    },
    removeHandler: (channel) => {
      handlers.delete(channel)
    },
  }
  const invoke = async (channel: string, ...args: unknown[]): Promise<AgentUsageIpcResult> => {
    const handler = handlers.get(channel)
    if (handler === undefined) throw new Error(`no handler for ${channel}`)
    return handler({}, ...args)
  }
  return { ipcMain, handlers, invoke }
}

const ACCESS: AgentUsageAccess = { claude_code: true, codex: false, opencode: false, antigravity: false }
const STATE: AgentSignInState = { provider: 'codex', flowId: 'f', phase: 'cancelled' }
const ACCOUNT: AgentAccount = { provider: 'codex', installed: true, version: null, signedIn: false, canSignIn: true, canSignOut: false }
const SUMMARY: AgentUsageSummary = {
  range: '24h',
  resolution: 'hour',
  timeZone: 'UTC',
  since: '',
  until: '',
  readAt: '',
  buckets: [],
  sources: [],
  prices: { source: '', generatedAt: '', unpricedModels: [] },
}

function recordingServices(calls: unknown[][]): AgentUsageHandlerServices {
  function record<T>(name: string, result: T): (...args: unknown[]) => Promise<T> {
    return (...args) => {
      calls.push([name, ...args])
      return Promise.resolve(result)
    }
  }
  return {
    usage: {
      getAccess: record('getAccess', ACCESS),
      setAccess: record('setAccess', ACCESS),
      getSummary: record('getSummary', SUMMARY),
    },
    limits: { getLimits: record('getLimits', { checkedAt: '', providers: [] }) },
    accounts: {
      get: record('get', ACCOUNT),
      startSignIn: record('startSignIn', STATE),
      cancelSignIn: (...args: unknown[]) => {
        calls.push(['cancelSignIn', ...args])
        return STATE
      },
      signOut: record('signOut', ACCOUNT),
    },
  }
}

describe('agent usage IPC handlers', () => {
  it('passes valid input to the one service method behind each channel', async () => {
    const calls: unknown[][] = []
    const { ipcMain, invoke } = fakeIpcMain()
    registerAgentUsageHandlers(ipcMain, recordingServices(calls))

    await invoke(AGENT_USAGE_IPC_CHANNELS.setAccess, 'codex', true)
    await invoke(AGENT_USAGE_IPC_CHANNELS.getSummary, { range: '30d', timeZone: 'Asia/Jakarta' })
    await invoke(AGENT_USAGE_IPC_CHANNELS.getLimits, { refresh: false })
    await invoke(AGENT_USAGE_IPC_CHANNELS.getAccount, 'antigravity')
    await invoke(AGENT_USAGE_IPC_CHANNELS.cancelSignIn, 'codex', 'flow-1')

    expect(calls).toEqual([
      ['setAccess', 'codex', true],
      ['getSummary', { range: '30d', timeZone: 'Asia/Jakarta' }],
      ['getLimits', { refresh: false }],
      ['get', 'antigravity'],
      ['cancelSignIn', 'codex', 'flow-1'],
    ])
  })

  it('refuses bad input before any service runs', async () => {
    const calls: unknown[][] = []
    const { ipcMain, invoke } = fakeIpcMain()
    registerAgentUsageHandlers(ipcMain, recordingServices(calls))

    await expect(invoke(AGENT_USAGE_IPC_CHANNELS.setAccess, 'codex', 'yes')).rejects.toThrow('true or false')
    await expect(invoke(AGENT_USAGE_IPC_CHANNELS.getSummary, { range: '1y', timeZone: 'UTC' })).rejects.toThrow('24h, 7d, 30d or 90d')
    await expect(invoke(AGENT_USAGE_IPC_CHANNELS.getSummary, { range: '7d', timeZone: 'Not/A_Zone' })).rejects.toThrow(RangeError)
    await expect(invoke(AGENT_USAGE_IPC_CHANNELS.getLimits, {})).rejects.toThrow('refresh')
    await expect(invoke(AGENT_USAGE_IPC_CHANNELS.startSignIn, 'gemini')).rejects.toThrow('Unknown coding agent')
    await expect(invoke(AGENT_USAGE_IPC_CHANNELS.cancelSignIn, 'codex', '')).rejects.toThrow('sign-in id')
    expect(calls).toEqual([])
  })

  it('removes every channel it added', () => {
    const { ipcMain, handlers } = fakeIpcMain()
    registerAgentUsageHandlers(ipcMain, recordingServices([]))

    unregisterAgentUsageHandlers(ipcMain)

    expect(handlers.size).toBe(0)
  })
})
