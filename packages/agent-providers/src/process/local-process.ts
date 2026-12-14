import type { ChildProcess } from 'child_process'
import { z } from 'zod'
import { getAgentProcessRuntime } from './process-runtime.js'

const DEFAULT_PROCESS_TERMINATION_GRACE_MS = 2_000
const DEFAULT_PROCESS_FORCE_KILL_WAIT_MS = 2_000
const GROUP_POLL_INTERVAL_MS = 50

export const processTerminationOutcomeSchema = z.enum([
  'already-exited',
  'gracefully-terminated',
  'forcefully-terminated',
  'termination-unconfirmed',
])

export type ProcessTerminationOutcome = z.infer<typeof processTerminationOutcomeSchema>

export interface ProcessTerminationResult {
  outcome: ProcessTerminationOutcome
  pid: number | undefined
  elapsedMs: number
}

export interface ProcessTerminationOptions {
  graceMs?: number
  forceKillWaitMs?: number
}

type TerminableProcess = Pick<
  ChildProcess,
  'pid' | 'exitCode' | 'signalCode' | 'kill' | 'once' | 'removeListener'
>

function hasExited(child: TerminableProcess): boolean {
  return (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null
}

function resolveDelay(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function isSignalableProcessGroup(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid
}

function isProcessGroupAlive(pid: number): boolean {
  if (!isSignalableProcessGroup(pid)) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!isSignalableProcessGroup(pid)) return
  try {
    process.kill(-pid, signal)
  } catch {
    // Group emptied in the meantime; liveness poll confirms it.
  }
}

function signalChild(child: TerminableProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal)
  } catch {
    // Exit waiter decides whether termination was confirmed.
  }
}

interface ProcessTerminationTarget {
  isGone: () => boolean
  signal: (name: NodeJS.Signals) => void
}

function processTerminationTarget(
  pid: number,
  child: TerminableProcess,
  hasSeenExit: () => boolean,
): ProcessTerminationTarget {
  if (isProcessGroupAlive(pid)) {
    return {
      isGone: () => !isProcessGroupAlive(pid),
      signal: (name) => {
        signalProcessGroup(pid, name)
      },
    }
  }
  return {
    isGone: () => hasSeenExit() || hasExited(child),
    signal: (name) => {
      signalChild(child, name)
    },
  }
}

async function waitUntil(isGone: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!isGone()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_INTERVAL_MS))
  }
  return true
}

async function killWindowsTree(child: TerminableProcess, timeoutMs: number): Promise<void> {
  const killed = await new Promise<boolean>((resolve) => {
    try {
      const taskkill = getAgentProcessRuntime().spawn(
        'C:\\Windows\\System32\\taskkill.exe',
        ['/pid', String(child.pid), '/T', '/F'],
        {
          stdio: 'ignore',
          windowsHide: true,
        },
      )
      const timer = setTimeout(() => {
        taskkill.removeAllListeners()
        try {
          taskkill.kill()
        } catch {
          // Already gone.
        }
        resolve(false)
      }, timeoutMs)
      taskkill.once('error', () => {
        clearTimeout(timer)
        resolve(false)
      })
      taskkill.once('exit', (code) => {
        clearTimeout(timer)
        resolve(code === 0)
      })
    } catch {
      resolve(false)
    }
  })
  if (!killed) signalChild(child, 'SIGKILL')
}

/** Resolves true once the child exits, or false after `timeoutMs`. */
export function waitForProcessExit(child: TerminableProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const settle = (exited: boolean): void => {
      clearTimeout(timer)
      child.removeListener('exit', onExit)
      child.removeListener('close', onExit)
      child.removeListener('error', onExit)
      resolve(exited)
    }
    const onExit = (): void => {
      settle(true)
    }
    const timer = setTimeout(() => {
      settle(hasExited(child))
    }, timeoutMs)
    child.once('exit', onExit)
    child.once('close', onExit)
    child.once('error', onExit)
  })
}

async function terminatePosixTree(
  child: TerminableProcess,
  pid: number,
  graceMs: number,
  forceKillWaitMs: number,
): Promise<ProcessTerminationOutcome> {
  let exitSeen = false
  const onExit = (): void => {
    exitSeen = true
  }
  child.once('exit', onExit)
  child.once('close', onExit)
  try {
    const target = processTerminationTarget(pid, child, () => exitSeen)
    if (target.isGone()) return 'already-exited'

    target.signal('SIGTERM')
    if (await waitUntil(target.isGone, graceMs)) return 'gracefully-terminated'
    target.signal('SIGKILL')
    const exitedAfterKill = await waitUntil(target.isGone, forceKillWaitMs)
    return exitedAfterKill ? 'forcefully-terminated' : 'termination-unconfirmed'
  } finally {
    child.removeListener('exit', onExit)
    child.removeListener('close', onExit)
  }
}

/**
 * Terminates a child and its process tree, resolving only once the tree has
 * exited or termination could not be confirmed. Never rejects.
 */
export async function terminateProcessTree(
  child: TerminableProcess,
  options: ProcessTerminationOptions = {},
): Promise<ProcessTerminationResult> {
  const startedAt = Date.now()
  const pid = child.pid
  const result = (outcome: ProcessTerminationOutcome): ProcessTerminationResult => ({
    outcome,
    pid,
    elapsedMs: Date.now() - startedAt,
  })
  if (pid === undefined) return result('already-exited')

  const forceKillWaitMs = resolveDelay(options.forceKillWaitMs, DEFAULT_PROCESS_FORCE_KILL_WAIT_MS)
  if (process.platform === 'win32') {
    if (hasExited(child)) return result('already-exited')
    await killWindowsTree(child, forceKillWaitMs)
    const exited = await waitForProcessExit(child, forceKillWaitMs)
    return result(exited ? 'forcefully-terminated' : 'termination-unconfirmed')
  }

  const graceMs = resolveDelay(options.graceMs, DEFAULT_PROCESS_TERMINATION_GRACE_MS)
  return result(await terminatePosixTree(child, pid, graceMs, forceKillWaitMs))
}
