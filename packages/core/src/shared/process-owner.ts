import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

let currentOwner: string | undefined

/**
 * A value that is different for each process that ever had this PID, or null when the platform
 * gives none cheaply (Windows) or the process cannot be read.
 */
function readProcessStart(pid: number): string | null {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
      // Field 22, counted after the command name, which can hold spaces and brackets.
      const startTicks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
      const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      return `${bootId}-${startTicks}`
    }
    if (process.platform === 'darwin') {
      const { stdout } = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        env: { LC_ALL: 'C', TZ: 'UTC' },
      })
      const startedAt = Date.parse(`${stdout.trim()} UTC`)
      return Number.isNaN(startedAt) ? null : String(startedAt)
    }
  } catch {
    // Unreadable is the same as unknown.
  }
  return null
}

/** Names this process so that another one can later tell whether it still runs. Safe in file names. */
export function currentProcessOwner(): string {
  if (currentOwner === undefined) {
    const start = readProcessStart(process.pid)
    currentOwner = start === null ? String(process.pid) : `${String(process.pid)}@${start}`
  }
  return currentOwner
}

/**
 * True when the named process no longer runs on this computer, also when its PID now belongs to
 * another process. When in doubt the owner counts as running.
 */
export function isProcessOwnerGone(owner: string): boolean {
  const [pid, recordedStart] = owner.split('@')
  try {
    process.kill(Number(pid), 0)
  } catch (error) {
    // EPERM means the process exists and belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
  if (recordedStart === undefined) return false
  const start = readProcessStart(Number(pid))
  return start !== null && start !== recordedStart
}
