import os from 'node:os'
import { z } from 'zod'
import type { AgentLimitWindow } from '@bitsentry-ce/core/features/agent-usage'
import { compareSemver, createCommandInvocation, parseSemver } from '@bitsentry-ce/agent-providers/probe'
import { getAgentProcessRuntime, terminateProcessTree } from '@bitsentry-ce/agent-providers/process'
import { agentCliEnv } from '../accounts/agent-cli-env.js'
import { unavailableLimits, type ProviderLimitsReader, type ProviderLimitsResult } from './agent-limits.service.js'

const USAGE_COMMAND_MIN_VERSION = '1.5.22'
const DEFAULT_USAGE_TIMEOUT_MS = 15_000
const MAX_STDOUT_BYTES = 256 * 1024
const MAX_STDERR_BYTES = 16 * 1024

const WINDOWS = new Map<string, { kind: AgentLimitWindow['kind']; minutes: number }>([
  ['5h', { kind: 'session', minutes: 5 * 60 }],
  ['weekly', { kind: 'weekly', minutes: 7 * 24 * 60 }],
])

const usageBucketSchema = z.object({
  id: z.string().min(1),
  window: z.string().optional(),
  remaining_fraction: z.number().optional(),
  reset_time: z.string().optional(),
})

const usageReplySchema = z.object({
  status: z.string(),
  command: z.object({
    name: z.literal('usage'),
    data: z.object({
      groups: z.array(z.object({ name: z.string().optional(), buckets: z.array(usageBucketSchema).optional() })),
    }),
  }),
})
type UsageReply = z.infer<typeof usageReplySchema>

/** The Antigravity binary to ask, and its version when known. */
export interface AntigravityBinary {
  resolvedPath: string
  version: string | null
}

export interface AntigravityLimitsReaderOptions {
  resolveBinary(): Promise<AntigravityBinary | null>
  timeoutMs?: number
}

interface UsageRun {
  exitCode: number | null
  stdout: string
  stderr: string
  outcome: 'exited' | 'timed_out' | 'too_much_output' | 'broken'
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

function resetTime(value: string | undefined): string | null {
  if (value === undefined) return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) || parsed <= 0 ? null : new Date(parsed).toISOString()
}

function familyName(groupName: string | undefined, bucketId: string): string {
  const name = groupName?.trim().replace(/^(gemini|claude and gpt)\s+models$/i, '$1')
  if (name !== undefined && name !== '') return name
  if (bucketId.startsWith('gemini-')) return 'Gemini'
  if (bucketId.startsWith('3p-')) return 'Claude and GPT'
  return 'Antigravity'
}

function mapUsageReply(reply: UsageReply): ProviderLimitsResult {
  if (reply.status !== 'SUCCESS') return unavailableLimits('failed')
  const windows: AgentLimitWindow[] = []
  for (const group of reply.command.data.groups) {
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction
      if (fraction === undefined || !Number.isFinite(fraction)) continue
      const known = WINDOWS.get(bucket.window ?? '')
      const family = familyName(group.name, bucket.id)
      const window: AgentLimitWindow = {
        id: `antigravity:${bucket.id}`,
        kind: known?.kind ?? 'other',
        usedPercent: clampPercent((1 - fraction) * 100),
        resetsAt: resetTime(bucket.reset_time),
        windowMinutes: known?.minutes ?? null,
      }
      windows.push(family.toLowerCase() === 'gemini' ? window : { ...window, scope: family })
    }
  }
  if (windows.length === 0) return unavailableLimits('not_supported')
  return { windows }
}

function parseUsageReply(stdout: string): UsageReply | undefined {
  try {
    const parsed = usageReplySchema.safeParse(JSON.parse(stdout.trim()))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function isTooOld(version: string | null): boolean {
  const parsed = parseSemver(version)
  const minimum = parseSemver(USAGE_COMMAND_MIN_VERSION)
  return parsed !== null && minimum !== null && compareSemver(parsed, minimum) < 0
}

async function runUsageCommand(binaryPath: string, signal: AbortSignal, timeoutMs: number): Promise<UsageRun> {
  signal.throwIfAborted()
  const invocation = createCommandInvocation(binaryPath, ['usage', '--json'])
  const child = getAgentProcessRuntime().spawn(invocation.command, invocation.args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: os.tmpdir(),
    detached: process.platform !== 'win32',
    env: { ...agentCliEnv(), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  let stdoutBytes = 0
  let stderrBytes = 0
  try {
    return await new Promise<UsageRun>((resolve, reject) => {
      const finish = (outcome: UsageRun['outcome'], exitCode: number | null = null): void => {
        resolve({
          exitCode,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          outcome,
        })
      }
      timer = setTimeout(() => finish('timed_out'), timeoutMs)
      onAbort = () => reject(new Error('The limits read was stopped.'))
      signal.addEventListener('abort', onAbort, { once: true })
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length
        if (stdoutBytes > MAX_STDOUT_BYTES) finish('too_much_output')
        else stdout.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length
        if (stderrBytes <= MAX_STDERR_BYTES) stderr.push(chunk)
      })
      child.once('error', () => finish('broken'))
      child.once('close', (code: number | null) => finish('exited', code))
    })
  } finally {
    clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    await terminateProcessTree(child)
  }
}

/**
 * Antigravity quota from the user's own `agy usage --json`, which reads the
 * account the CLI is signed in with. It runs with no input, a timeout and its
 * process group stopped afterwards. Versions before 1.5.22 have no such
 * command. Each bucket is a window, named by its model family unless it is
 * Gemini's. A reply this app cannot read means the CLI does not offer limits;
 * a failed or stopped command means the read failed.
 */
export function createAntigravityLimitsReader(options: AntigravityLimitsReaderOptions): ProviderLimitsReader {
  return async (signal) => {
    signal.throwIfAborted()
    const binary = await options.resolveBinary()
    signal.throwIfAborted()
    if (binary === null) return unavailableLimits('not_installed')
    if (isTooOld(binary.version)) return unavailableLimits('not_supported')
    const run = await runUsageCommand(binary.resolvedPath, signal, options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS)
    if (run.outcome !== 'exited') return unavailableLimits('failed')
    if (run.exitCode === 0) {
      const reply = parseUsageReply(run.stdout)
      return reply === undefined ? unavailableLimits('not_supported') : mapUsageReply(reply)
    }
    if (/please sign in|not signed in/i.test(run.stderr)) return unavailableLimits('not_signed_in')
    if (/unexpected argument "usage"/.test(run.stderr)) return unavailableLimits('not_supported')
    return unavailableLimits('failed')
  }
}
