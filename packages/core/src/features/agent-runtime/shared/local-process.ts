import { spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import { Writable } from 'stream'
import type { Readable } from 'stream'
import { Effect } from 'effect'
import type { Scope } from 'effect'
import { WINDOWS_ONE_LINE_COMMAND_MESSAGE } from '../types'

const DEFAULT_PROCESS_TERMINATION_GRACE_MS = 2_000
const DEFAULT_PROCESS_FORCE_KILL_WAIT_MS = 2_000

type ProcessTerminationOutcome =
  | 'already-exited'
  | 'gracefully-terminated'
  | 'forcefully-terminated'
  | 'termination-unconfirmed'

export interface ProcessTerminationResult {
  outcome: ProcessTerminationOutcome
  pid: number | undefined
  elapsedMs: number
}

export interface ProcessTerminationOptions {
  graceMs?: number
  forceKillWaitMs?: number
  spawnProcess?: typeof spawn
}

type TerminableProcess = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill' | 'once' | 'removeListener'>

function hasExited(child: TerminableProcess): boolean {
  return (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null
}

function resolveDelay(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

const GROUP_POLL_INTERVAL_MS = 50

/**
 * True when `-pid` names the process group of one detached child. Never
 * `-1` (every process the user may signal), `0` (the caller's own group),
 * `1` (init), a missing or non-integer PID, or the caller itself.
 */
function isSignalableProcessGroup(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid
}

/**
 * True while any member of the POSIX process group led by `pid` (a child
 * spawned with `detached: true`) is alive. ESRCH, EPERM and an unsafe PID all count
 * as gone, in which case the caller falls back to the direct child.
 */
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
    // The group emptied in the meantime; the liveness poll confirms it.
  }
}

function signalChild(child: TerminableProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal)
  } catch {
    // The exit waiter decides whether termination was confirmed.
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

async function killWindowsTree(
  child: TerminableProcess,
  timeoutMs: number,
  spawnProcess: typeof spawn,
): Promise<void> {
  const killed = await new Promise<boolean>((resolve) => {
    try {
      const taskkill = spawnProcess('C:\\Windows\\System32\\taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        // Do not leave a hung taskkill.exe behind.
        taskkill.removeAllListeners()
        try { taskkill.kill() } catch { /* already gone */ }
        resolve(false)
      }, timeoutMs)
      taskkill.once('error', () => { clearTimeout(timer); resolve(false) })
      taskkill.once('exit', (code) => { clearTimeout(timer); resolve(code === 0) })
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
    const onExit = (): void => { settle(true) }
    const timer = setTimeout(() => { settle(hasExited(child)) }, timeoutMs)
    child.once('exit', onExit)
    child.once('close', onExit)
    child.once('error', onExit)
  })
}

/**
 * Terminates a child and its process tree, resolving only once the tree has
 * exited or termination could not be confirmed. Never rejects.
 *
 * POSIX: the process group led by the child is the unit, even when the leader
 * has already exited (the kernel does not reuse a PID that is still a live
 * PGID). SIGTERM the group, poll until it is empty for `graceMs`, then SIGKILL
 * and poll for `forceKillWaitMs`. Without a group, the direct child is used.
 * Windows: `taskkill /T /F` on the tree, then wait.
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
    await killWindowsTree(child, forceKillWaitMs, options.spawnProcess ?? spawn)
    return result(await waitForProcessExit(child, forceKillWaitMs) ? 'forcefully-terminated' : 'termination-unconfirmed')
  }

  const graceMs = resolveDelay(options.graceMs, DEFAULT_PROCESS_TERMINATION_GRACE_MS)
  return result(await terminatePosixTree(child, pid, graceMs, forceKillWaitMs))
}

async function terminatePosixTree(
  child: TerminableProcess,
  pid: number,
  graceMs: number,
  forceKillWaitMs: number,
): Promise<ProcessTerminationOutcome> {
  let exitSeen = false
  const onExit = (): void => { exitSeen = true }
  child.once('exit', onExit)
  child.once('close', onExit)
  try {
    // Without a live group (not detached, or EPERM) fall back to the direct child.
    let target = { isGone: () => exitSeen || hasExited(child), signal: (name: NodeJS.Signals) => { signalChild(child, name) } }
    if (isProcessGroupAlive(pid)) {
      target = { isGone: () => !isProcessGroupAlive(pid), signal: (name: NodeJS.Signals) => { signalProcessGroup(pid, name) } }
    }
    if (target.isGone()) return 'already-exited'

    target.signal('SIGTERM')
    if (await waitUntil(target.isGone, graceMs)) return 'gracefully-terminated'
    target.signal('SIGKILL')
    return await waitUntil(target.isGone, forceKillWaitMs) ? 'forcefully-terminated' : 'termination-unconfirmed'
  } finally {
    child.removeListener('exit', onExit)
    child.removeListener('close', onExit)
  }
}

/**
 * Scoped child process: closing the scope (success, failure, timeout or
 * interruption) terminates the process tree and waits for it to exit.
 */
export function acquireChildProcess<C extends ChildProcess>(
  spawnChild: () => C,
  options?: ProcessTerminationOptions,
): Effect.Effect<C, Error, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.try({
      try: spawnChild,
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (child) => Effect.promise(() => terminateProcessTree(child, options)),
  )
}

/** Carries the command text. As an argument, `pgrep -f` in a command would find our own processes by it. */
const OWNED_COMMAND_ENV = 'BITSENTRY_OWNED_COMMAND'

/**
 * Runs the command and keeps a watcher in the command's own process group. The watcher reads
 * descriptor 3, which only this process holds open: a line means that the command is done, and end
 * of file means that this process died, however it died. It then ends its own group (`kill 0`), so it
 * needs no PID and can never reach a process that is not ours. It is started twice removed, so the
 * command does not see it as a child.
 */
const POSIX_OWNED_SHELL =
  '( { read -r line && exit; trap "" TERM; kill -TERM 0; sleep 2; kill -KILL 0; } <&3 3<&- >/dev/null 2>&1 & ); ' +
  `exec 3<&-; set -- "$${OWNED_COMMAND_ENV}"; unset ${OWNED_COMMAND_ENV}; exec /bin/sh -c "$1"`

/**
 * Windows has no process groups, and a dead parent takes only its direct child along. This small
 * parent outlives the app, holds the command's process handle (so its PID cannot be reused) and ends
 * the tree when its input closes.
 */
const WINDOWS_OWNED_SHELL = `
const command = process.env.${OWNED_COMMAND_ENV};
delete process.env.${OWNED_COMMAND_ENV};
delete process.env.ELECTRON_RUN_AS_NODE;
const { spawn } = require('child_process');
const child = spawn(command, { shell: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
child.on('exit', (code) => process.exit(code === null ? 1 : code));
process.stdin.on('close', () => {
  // Detached, because this process can end before taskkill reached the whole tree.
  const options = { detached: true, stdio: 'ignore', windowsHide: true };
  spawn('C:\\\\Windows\\\\System32\\\\taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], options)
    .on('error', () => child.kill());
}).on('error', () => {}).resume();
`

export type OwnedShellProcess = ChildProcess & { stdout: Readable; stderr: Readable }

/**
 * Starts a shell command that ends, with its child processes, when this process dies, also when it
 * is killed. Call `releaseOwnedShell` once the command is done.
 */
export function spawnOwnedShell(
  command: string,
  env: NodeJS.ProcessEnv,
  spawnProcess: typeof spawn = spawn,
): OwnedShellProcess {
  // Detached on Windows: the small parent is not ended together with the app.
  if (process.platform === 'win32') {
    // Cmd.exe stops at the first line break, also one before the command, and then reports success.
    const [line = ' ', ...otherLines] = command.split(/[\r\n]/).filter((text) => text.trim() !== '')
    if (otherLines.length > 0) throw new Error(WINDOWS_ONE_LINE_COMMAND_MESSAGE)
    return spawnProcess(process.execPath, ['-e', WINDOWS_OWNED_SHELL], {
      env: { ...env, [OWNED_COMMAND_ENV]: line, ELECTRON_RUN_AS_NODE: '1' },
      detached: true,
      windowsHide: true,
      stdio: 'pipe',
    })
  }
  // Detached on POSIX: a new session keeps /dev/tty prompts from attaching to the desktop process terminal.
  return spawnProcess('/bin/sh', ['-c', POSIX_OWNED_SHELL], {
    env: { ...env, [OWNED_COMMAND_ENV]: command },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  }) as OwnedShellProcess
}

/** Tells the POSIX watcher that the command is done, so that what it left running on purpose stays. */
export function releaseOwnedShell(child: OwnedShellProcess): void {
  const lifeline = child.stdio.at(3)
  if (!(lifeline instanceof Writable)) return
  // The watcher is gone already when the whole group was ended.
  lifeline.on('error', () => undefined)
  lifeline.end('\n', () => { lifeline.destroy() })
}
