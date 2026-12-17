import { spawn } from 'node:child_process'
import os from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import type { AgentProviderKey, AgentUsageAccess } from '@bitsentry-ce/core/features/agent-usage'
import type { JsonObject, JsonValue } from '@bitsentry-ce/core/shared/json'
import type { CodexAccountSession } from '@bitsentry-ce/coding-agents/accounts/codex-account-session'
import {
  AgentLimitsService,
  unavailableLimits,
  type ProviderLimitsReader,
  type ProviderLimitsResult,
} from '@bitsentry-ce/coding-agents/limits/agent-limits.service'
import { createClaudeCodeLimitsReader } from '@bitsentry-ce/coding-agents/limits/createClaudeCodeLimitsReader'
import { createCodexLimitsReader, mapCodexRateLimits, readCodexLimits } from '@bitsentry-ce/coding-agents/limits/codex-limits'
import { setAgentProcessRuntimeForTesting } from '@bitsentry-ce/agent-providers/process'

const RESETS_AT_SECONDS = 1_773_200_000

function codexWindow(usedPercent: number, windowDurationMins: number) {
  return { usedPercent, windowDurationMins, resetsAt: RESETS_AT_SECONDS }
}

describe('mapCodexRateLimits', () => {
  it('maps the five hour and weekly windows with their reset times', () => {
    expect(
      mapCodexRateLimits({
        rateLimitsByLimitId: {
          codex: { limitId: 'codex', primary: codexWindow(12, 300), secondary: codexWindow(47, 10_080), planType: 'plus' },
        },
      }),
    ).toEqual({
      plan: 'ChatGPT Plus',
      windows: [
        { id: 'codex:primary', kind: 'session', usedPercent: 12, resetsAt: new Date(RESETS_AT_SECONDS * 1000).toISOString(), windowMinutes: 300 },
        { id: 'codex:secondary', kind: 'weekly', usedPercent: 47, resetsAt: new Date(RESETS_AT_SECONDS * 1000).toISOString(), windowMinutes: 10_080 },
      ],
    })
  })

  it('calls a month-long primary window monthly, as free plans report it', () => {
    const mapped = mapCodexRateLimits({ rateLimits: { limitId: 'codex', primary: codexWindow(5, 43_200), planType: 'free' } })

    expect(mapped.windows.map((window) => window.kind)).toEqual(['monthly'])
    expect(mapped.plan).toBe('ChatGPT Free')
  })

  it('keeps percentages between 0 and 100 and leaves out a plan it does not know', () => {
    const mapped = mapCodexRateLimits({ rateLimits: { primary: { usedPercent: 140 }, planType: 'mystery' } })

    expect(mapped).toEqual({ windows: [{ id: 'codex:primary', kind: 'session', usedPercent: 100, resetsAt: null, windowMinutes: null }] })
  })

  it('names a window without a length by its slot and plan, as paid and Free or Go plans use them', () => {
    const paid = mapCodexRateLimits({ rateLimits: { primary: { usedPercent: 10 }, secondary: { usedPercent: 20 }, planType: 'plus' } })
    const go = mapCodexRateLimits({ rateLimits: { primary: { usedPercent: 30 }, planType: 'go' } })
    const goFromAccount = mapCodexRateLimits({ rateLimits: { primary: { usedPercent: 30 } } }, 'free')

    expect(paid.windows.map((window) => [window.kind, window.windowMinutes])).toEqual([['session', null], ['weekly', null]])
    expect(go.windows.map((window) => window.kind)).toEqual(['monthly'])
    expect(goFromAccount.windows.map((window) => window.kind)).toEqual(['monthly'])
  })

  it('shows a seat credit limit as a monthly window of what is used', () => {
    const mapped = mapCodexRateLimits({
      rateLimits: { limitId: 'codex', individualLimit: { remainingPercent: 35, resetsAt: RESETS_AT_SECONDS }, planType: 'business' },
    })

    expect(mapped.windows).toEqual([
      { id: 'codex:individual', kind: 'monthly', usedPercent: 65, resetsAt: new Date(RESETS_AT_SECONDS * 1000).toISOString(), windowMinutes: null },
    ])
  })

  it('names the Pro 100 and Pro 500 plans', () => {
    expect(mapCodexRateLimits({ rateLimits: { planType: 'prolite' } }).plan).toBe('ChatGPT Pro 100')
    expect(mapCodexRateLimits({ rateLimits: { planType: 'promax' } }).plan).toBe('ChatGPT Pro 500')
  })

  it('ignores a limit other than the codex one', () => {
    expect(mapCodexRateLimits({ rateLimits: { limitId: 'other-model', primary: codexWindow(90, 300) } })).toEqual({ windows: [] })
  })
})

function fakeSession(responses: Record<string, JsonValue>): CodexAccountSession & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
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

describe('readCodexLimits', () => {
  it('reads limits of a ChatGPT account', async () => {
    const session = fakeSession({
      'account/read': { account: { type: 'chatgpt', planType: 'pro' } },
      'account/rateLimits/read': { rateLimits: { limitId: 'codex', primary: codexWindow(1, 300) } },
    })

    await expect(readCodexLimits(session)).resolves.toMatchObject({ plan: 'ChatGPT Pro', windows: [{ kind: 'session' }] })
  })

  it('does not ask for limits when nobody is signed in or the account uses an API key', async () => {
    const signedOut = fakeSession({ 'account/read': { account: null } })
    const apiKey = fakeSession({ 'account/read': { account: { type: 'apiKey' } } })

    await expect(readCodexLimits(signedOut)).resolves.toEqual(unavailableLimits('not_signed_in'))
    await expect(readCodexLimits(apiKey)).resolves.toEqual(unavailableLimits('not_supported'))
    expect([...signedOut.calls, ...apiKey.calls]).toEqual(['account/read', 'account/read'])
  })
})

function clock(startMs: number) {
  let now = startMs
  return { now: () => now, advance: (ms: number) => { now += ms } }
}

function allowed(...providers: AgentProviderKey[]) {
  const access: AgentUsageAccess = { claude_code: false, codex: false, opencode: false, antigravity: false }
  for (const provider of providers) access[provider] = true
  return { get: () => Promise.resolve({ ...access }) }
}

function countingReader(result: ProviderLimitsResult): ProviderLimitsReader & { calls: number } {
  const reader = Object.assign(() => {
    reader.calls += 1
    return Promise.resolve(result)
  }, { calls: 0 })
  return reader
}

const notSupported: ProviderLimitsReader = () => Promise.resolve(unavailableLimits('not_supported'))

describe('AgentLimitsService', () => {
  it('asks no provider the user has not allowed', async () => {
    const codex = countingReader({ windows: [] })
    const service = new AgentLimitsService({
      access: allowed(),
      readers: { claude_code: notSupported, codex, opencode: notSupported, antigravity: notSupported },
    })

    const report = await service.getLimits({ refresh: true })

    expect(codex.calls).toBe(0)
    expect(report.providers.map((limits) => limits.unavailable?.reason)).toEqual(['not_allowed', 'not_allowed', 'not_allowed', 'not_allowed'])
  })

  it('reuses a report under five minutes old and never asks a provider twice in a minute', async () => {
    const time = clock(Date.parse('2026-03-10T12:00:00Z'))
    const codex = countingReader({ plan: 'ChatGPT Plus', windows: [] })
    const service = new AgentLimitsService({
      access: allowed('codex'),
      readers: { claude_code: notSupported, codex, opencode: notSupported, antigravity: notSupported },
      now: time.now,
    })

    await service.getLimits({ refresh: false })
    time.advance(30_000)
    await service.getLimits({ refresh: true })
    expect(codex.calls).toBe(1)

    time.advance(60_000)
    await service.getLimits({ refresh: false })
    expect(codex.calls).toBe(1)
    await service.getLimits({ refresh: true })
    expect(codex.calls).toBe(2)

    time.advance(5 * 60_000)
    await service.getLimits({ refresh: false })
    expect(codex.calls).toBe(3)
  })

  it('asks once for concurrent reports', async () => {
    const codex = countingReader({ windows: [] })
    const service = new AgentLimitsService({
      access: allowed('codex'),
      readers: { claude_code: notSupported, codex, opencode: notSupported, antigravity: notSupported },
    })

    await Promise.all([service.getLimits({ refresh: true }), service.getLimits({ refresh: true })])

    expect(codex.calls).toBe(1)
  })

  it('reports a failing or hanging provider as failed without failing the others', async () => {
    let aborted = false
    const hanging: ProviderLimitsReader = (signal) =>
      new Promise(() => {
        signal.addEventListener('abort', () => {
          aborted = true
        })
      })
    const service = new AgentLimitsService({
      access: allowed('claude_code', 'codex', 'antigravity'),
      readers: {
        claude_code: () => Promise.reject(new Error('boom')),
        codex: hanging,
        opencode: notSupported,
        antigravity: countingReader({ windows: [] }),
      },
      timeoutMs: 20,
    })

    const report = await service.getLimits({ refresh: true })

    expect(report.providers.map((limits) => limits.unavailable?.reason ?? 'ok')).toEqual(['failed', 'failed', 'not_allowed', 'ok'])
    expect(report.providers[0].unavailable?.notice).toEqual({ code: 'limits_read_failed' })
    expect(aborted).toBe(true)
  })

  it('does not keep a read that was running when the provider was invalidated', async () => {
    let calls = 0
    let finishFirst: (result: ProviderLimitsResult) => void = () => {}
    const codex: ProviderLimitsReader = () => {
      calls += 1
      if (calls === 1) return new Promise((resolve) => { finishFirst = resolve })
      return Promise.resolve({ plan: 'ChatGPT Pro', windows: [] })
    }
    const service = new AgentLimitsService({
      access: allowed('codex'),
      readers: { claude_code: notSupported, codex, opencode: notSupported, antigravity: notSupported },
    })

    const stale = service.getLimits({ refresh: false })
    await Promise.resolve()
    service.invalidate('codex')
    finishFirst({ plan: 'ChatGPT Plus', windows: [] })
    await stale
    const fresh = await service.getLimits({ refresh: false })

    expect(calls).toBe(2)
    expect(fresh.providers[1].plan).toBe('ChatGPT Pro')
  })

  it('tries a failed provider again after a minute, and at once after invalidate', async () => {
    const time = clock(0)
    let fail = true
    let calls = 0
    const codex: ProviderLimitsReader = () => {
      calls += 1
      return fail ? Promise.reject(new Error('down')) : Promise.resolve({ windows: [] })
    }
    const service = new AgentLimitsService({
      access: allowed('codex'),
      readers: { claude_code: notSupported, codex, opencode: notSupported, antigravity: notSupported },
      now: time.now,
    })

    await service.getLimits({ refresh: false })
    fail = false
    await service.getLimits({ refresh: false })
    expect(calls).toBe(1)
    time.advance(60_000)
    const report = await service.getLimits({ refresh: false })
    expect(calls).toBe(2)
    expect(report.providers[1].unavailable).toBeUndefined()

    service.invalidate('codex')
    await service.getLimits({ refresh: false })
    expect(calls).toBe(3)
  })
})

describe('createCodexLimitsReader', () => {
  it('starts no app-server when the read was already stopped', async () => {
    let opened = 0
    const reader = createCodexLimitsReader({
      resolveBinary: () => Promise.resolve('codex'),
      openSession: () => {
        opened += 1
        return Promise.resolve(fakeSession({}))
      },
    })

    await expect(reader(AbortSignal.abort())).rejects.toThrow()
    expect(opened).toBe(0)
  })

  it('closes an app-server that started after the read was stopped, without asking it anything', async () => {
    const controller = new AbortController()
    const session = fakeSession({ 'account/read': { account: null } })
    let closed = 0
    const reader = createCodexLimitsReader({
      resolveBinary: () => Promise.resolve('codex'),
      openSession: () => {
        controller.abort()
        return Promise.resolve({ ...session, close: () => { closed += 1; return Promise.resolve() } })
      },
    })

    await expect(reader(controller.signal)).rejects.toThrow()
    expect(session.calls).toEqual([])
    expect(closed).toBeGreaterThan(0)
  })
})

const CLAUDE_USAGE = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 42, resets_at: '2026-03-10T17:00:00Z' },
    seven_day: { utilization: 130, resets_at: null },
    model_scoped: [{ display_name: 'Example Model', utilization: 9, resets_at: '2026-03-14T00:00:00Z' }],
    extra_usage: { is_enabled: true, monthly_limit: 2_000, used_credits: 500, utilization: null },
    spend: null,
  },
}

function fakeClaude(reply: string) {
  const pids: number[] = []
  const folders: (string | URL | undefined)[] = []
  const script = `
    const reply = ${JSON.stringify(reply)}
    require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const request = JSON.parse(line)
      if (request.request.subtype === 'initialize') {
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: {} } }))
      } else if (reply === 'exit') {
        process.exit(1)
      } else if (reply !== 'hang') {
        console.log(reply.replace('REQUEST_ID', request.request_id))
      }
    })
    setInterval(() => {}, 1000)
  `
  setAgentProcessRuntimeForTesting({
    spawn: ((_command: string, _args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      folders.push(options.cwd)
      const child = spawn(process.execPath, ['-e', script], options)
      if (child.pid !== undefined) pids.push(child.pid)
      return child
    }) as typeof spawn,
  })
  return { pids, folders }
}

function usageReply(subtype: string, response: unknown): string {
  return JSON.stringify({ type: 'control_response', response: { subtype, request_id: 'REQUEST_ID', response } })
}

function claudeReader(options: { signedIn?: boolean | null; method?: 'subscription' | 'api_key'; timeoutMs?: number } = {}) {
  return createClaudeCodeLimitsReader({
    resolveBinary: () => Promise.resolve('claude'),
    readAccount: () => Promise.resolve({ signedIn: options.signedIn ?? true, method: options.method ?? 'subscription', plan: 'Claude Max 5x' }),
    timeoutMs: options.timeoutMs ?? 5_000,
  })
}

function isAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('createClaudeCodeLimitsReader', () => {
  afterEach(() => {
    setAgentProcessRuntimeForTesting({})
  })

  it('maps the session, weekly, model and extra usage windows and stops the process', async () => {
    const fake = fakeClaude(usageReply('success', CLAUDE_USAGE))

    const result = await claudeReader()(new AbortController().signal)

    expect(result).toEqual({
      plan: 'Claude Max 5x',
      windows: [
        { id: 'claude_code:five_hour', kind: 'session', usedPercent: 42, resetsAt: '2026-03-10T17:00:00.000Z', windowMinutes: 300 },
        { id: 'claude_code:weekly', kind: 'weekly', usedPercent: 100, resetsAt: null, windowMinutes: 10_080 },
        { id: 'claude_code:weekly:example_model', kind: 'weekly', scope: 'Example Model', usedPercent: 9, resetsAt: '2026-03-14T00:00:00.000Z', windowMinutes: 10_080 },
        { id: 'claude_code:monthly_spend', kind: 'monthly', usedPercent: 25, resetsAt: null, windowMinutes: null },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(isAlive(fake.pids[0])).toBe(false)
  })

  it('leaves out a window with no usage, and keeps the windows when the spend block is off, partial or changed', async () => {
    const usage = (rateLimits: JsonObject) => usageReply('success', { rate_limits_available: true, rate_limits: rateLimits })
    const ids = async (): Promise<string[]> => {
      const result = await claudeReader()(new AbortController().signal)
      return 'windows' in result ? result.windows.map((window) => window.id) : []
    }

    fakeClaude(usage({ five_hour: { utilization: null, resets_at: null }, seven_day: { utilization: 10, resets_at: null } }))
    expect(await ids()).toEqual(['claude_code:weekly'])

    fakeClaude(usage({ five_hour: { utilization: 25, resets_at: null }, spend: { enabled: false } }))
    expect(await ids()).toEqual(['claude_code:five_hour'])

    fakeClaude(usage({
      five_hour: { utilization: 25, resets_at: null },
      spend: { enabled: true, used: { amount_minor: 5 } },
      extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 50 },
    }))
    expect(await ids()).toEqual(['claude_code:five_hour', 'claude_code:monthly_spend'])

    fakeClaude(usage({ seven_day: { utilization: 30, resets_at: null }, spend: 'unlimited' }))
    expect(await ids()).toEqual(['claude_code:weekly'])
  })

  it('runs the CLI in the temporary folder and ignores answers to requests it did not send', async () => {
    const stray = JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'someone-else' } })
    const fake = fakeClaude(`${stray}\n${usageReply('success', CLAUDE_USAGE)}`)

    const result = await claudeReader()(new AbortController().signal)

    expect(result).toMatchObject({ windows: [{ id: 'claude_code:five_hour' }, {}, {}, {}] })
    expect(fake.folders).toEqual([os.tmpdir()])
  })

  it('does not read the account when the read stops while the CLI is being found', async () => {
    const controller = new AbortController()
    let accountReads = 0
    const reader = createClaudeCodeLimitsReader({
      resolveBinary: () => {
        controller.abort()
        return Promise.resolve('claude')
      },
      readAccount: () => {
        accountReads += 1
        return Promise.resolve({ signedIn: true, method: 'subscription' })
      },
    })

    await expect(reader(controller.signal)).rejects.toThrow()
    expect(accountReads).toBe(0)
  })

  it('says limits are not offered when the CLI refuses, answers something unknown, or does not answer', async () => {
    fakeClaude(usageReply('error', { error: 'unknown request' }))
    await expect(claudeReader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))

    fakeClaude(usageReply('success', { rate_limits_available: 'maybe' }))
    await expect(claudeReader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))

    fakeClaude('not json at all')
    await expect(claudeReader({ timeoutMs: 200 })(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))

    fakeClaude(usageReply('success', { rate_limits_available: false }))
    await expect(claudeReader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))
  })

  it('reports a read that failed when the process exits before it answers', async () => {
    fakeClaude('exit')

    await expect(claudeReader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('failed'))
  })

  it('stops the process when the read is stopped', async () => {
    const fake = fakeClaude('hang')
    const controller = new AbortController()
    const read = claudeReader()(controller.signal)
    await new Promise((resolve) => setTimeout(resolve, 300))

    controller.abort()

    await expect(read).rejects.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(isAlive(fake.pids[0])).toBe(false)
  })

  it('starts nothing for an account that is signed out or uses an API key', async () => {
    const fake = fakeClaude(usageReply('success', CLAUDE_USAGE))

    await expect(claudeReader({ signedIn: false })(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_signed_in'))
    await expect(claudeReader({ method: 'api_key' })(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))
    await expect(claudeReader()(AbortSignal.abort())).rejects.toThrow()
    expect(fake.pids).toEqual([])
  })
})
