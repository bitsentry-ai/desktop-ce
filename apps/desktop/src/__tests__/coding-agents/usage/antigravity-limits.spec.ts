import os from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { setAgentProcessRuntimeForTesting } from '@bitsentry-ce/agent-providers/process'
import { fakeAgentCli } from '../../helpers/fakeAgentCli'
import { isProcessAlive } from '../../helpers/isProcessAlive'
import { unavailableLimits } from '@bitsentry-ce/coding-agents/limits/agent-limits.service'
import {
  createAntigravityLimitsReader,
  type AntigravityBinary,
} from '@bitsentry-ce/coding-agents/limits/createAntigravityLimitsReader'

const USAGE_REPLY = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-03-14T00:00:00Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0.4, reset_time: '2026-03-10T17:00:00Z' }],
        },
        { buckets: [{ id: 'other-daily', window: 'daily', remaining_fraction: -0.5 }, { id: 'no-fraction', window: '5h' }] },
      ],
    },
  },
}

function replying(stdout: string, options: { stderr?: string; exitCode?: number } = {}): string {
  return `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(options.stderr ?? '')}); setTimeout(() => process.exit(${String(options.exitCode ?? 0)}), 20)`
}

function reader(binary: AntigravityBinary | null = { resolvedPath: 'agy', version: '1.5.30' }, timeoutMs = 5_000) {
  return createAntigravityLimitsReader({ resolveBinary: () => Promise.resolve(binary), timeoutMs })
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('createAntigravityLimitsReader', () => {
  afterEach(() => {
    setAgentProcessRuntimeForTesting({})
  })

  it('maps each quota bucket to a window named by its model family, from agy usage --json', async () => {
    const fake = fakeAgentCli(replying(JSON.stringify(USAGE_REPLY)))

    const result = await reader()(new AbortController().signal)

    expect(result).toEqual({
      windows: [
        { id: 'antigravity:gemini-weekly', kind: 'weekly', usedPercent: 25, resetsAt: '2026-03-14T00:00:00.000Z', windowMinutes: 10_080 },
        { id: 'antigravity:gemini-5h', kind: 'session', usedPercent: 0, resetsAt: null, windowMinutes: 300 },
        { id: 'antigravity:3p-5h', kind: 'session', scope: 'Claude and GPT', usedPercent: 60, resetsAt: '2026-03-10T17:00:00.000Z', windowMinutes: 300 },
        { id: 'antigravity:other-daily', kind: 'other', scope: 'Antigravity', usedPercent: 100, resetsAt: null, windowMinutes: null },
      ],
    })
    expect(fake.calls).toMatchObject([
      { args: ['usage', '--json'], cwd: os.tmpdir(), env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
    ])
    await settle(100)
    expect(isProcessAlive(fake.pids[0])).toBe(false)
  })

  it('starts nothing for a CLI that is missing or older than the usage command', async () => {
    const fake = fakeAgentCli(replying(JSON.stringify(USAGE_REPLY)))

    await expect(reader(null)(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_installed'))
    await expect(reader({ resolvedPath: 'agy', version: '1.5.21' })(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))
    expect(fake.calls).toEqual([])
  })

  it('says to sign in, or that limits are not offered, from what the CLI prints when it fails', async () => {
    fakeAgentCli(replying('', { stderr: 'Please sign in with agy login first.', exitCode: 1 }))
    await expect(reader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_signed_in'))

    fakeAgentCli(replying('', { stderr: 'error: unexpected argument "usage"', exitCode: 2 }))
    await expect(reader({ resolvedPath: 'agy', version: null })(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))

    fakeAgentCli(replying('', { stderr: 'network unreachable', exitCode: 1 }))
    await expect(reader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('failed'))
  })

  it('never guesses from a reply it does not know', async () => {
    fakeAgentCli(replying('quota: plenty'))
    await expect(reader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))

    fakeAgentCli(replying(JSON.stringify({ ...USAGE_REPLY, status: 'ERROR' })))
    await expect(reader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('failed'))

    fakeAgentCli(replying(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } })))
    await expect(reader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))

    fakeAgentCli(replying(JSON.stringify({ status: 'SUCCESS', command: { name: 'models', data: { groups: [] } } })))
    await expect(reader()(new AbortController().signal)).resolves.toEqual(unavailableLimits('not_supported'))
  })

  it('stops a CLI that does not answer in time, or when the read is stopped', async () => {
    const hung = fakeAgentCli('setInterval(() => {}, 1000)')
    await expect(reader(undefined, 200)(new AbortController().signal)).resolves.toEqual(unavailableLimits('failed'))
    await settle(100)
    expect(isProcessAlive(hung.pids[0])).toBe(false)

    const stopped = fakeAgentCli('setInterval(() => {}, 1000)')
    const controller = new AbortController()
    const read = reader()(controller.signal)
    await settle(200)
    controller.abort()
    await expect(read).rejects.toThrow()
    await settle(100)
    expect(isProcessAlive(stopped.pids[0])).toBe(false)
  })
})
