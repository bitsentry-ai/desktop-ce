import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { currentProcessOwner, isProcessOwnerGone } from '@bitsentry-ce/core/shared/process-owner'

/** What the system answers while another process makes or removes the same directory. */
const CONTENTION_CODES = new Set(['EEXIST', 'ENOENT', 'EINVAL', 'EPERM', 'EBUSY'])

async function tryCreate(lockPath: string, entry: string): Promise<boolean> {
  try {
    await mkdir(lockPath, { mode: 0o700 })
    await mkdir(entry)
    if ((await readdir(lockPath)).length === 1) return true
    // This process was so slow that the lock was cleared and taken by another one in between.
    await rmdir(entry)
  } catch (error) {
    if (!CONTENTION_CODES.has(String((error as NodeJS.ErrnoException).code))) throw error
  }
  return false
}

/** Renaming the entry of the dead holder is the takeover, so only one process can win. */
async function tryTakeOver(lockPath: string, entry: string): Promise<boolean> {
  const [holder] = await readdir(lockPath)
  if (holder === undefined) {
    // Another process makes this lock right now, or it died before it added its entry.
    if (Date.now() - (await stat(lockPath)).mtimeMs > 1_000) await rmdir(lockPath)
    return false
  }
  let [owner] = holder.split('.')
  if (holder === 'owner.json') {
    // Written by earlier versions.
    const { pid } = JSON.parse(await readFile(path.join(lockPath, holder), 'utf8')) as { pid: number }
    owner = String(pid)
  }
  if (!isProcessOwnerGone(owner)) return false
  await rename(path.join(lockPath, holder), entry)
  return true
}

/**
 * Takes a lock that others respect while this process lives and take over once it died. The lock is
 * a directory with one entry, named after its holder. Resolves with the release function, or null
 * when the lock is still held after `waitMs`.
 */
export async function acquireOwnerLock(lockPath: string, waitMs: number): Promise<(() => Promise<void>) | null> {
  const entry = path.join(lockPath, `${currentProcessOwner()}.${randomUUID()}`)
  const deadline = Date.now() + waitMs
  let nextCheckAt = 0
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })
  while (!(await tryCreate(lockPath, entry))) {
    if (Date.now() >= nextCheckAt) {
      // Every half second, because on macOS this check starts a process.
      nextCheckAt = Date.now() + 500
      // An error means that another process changed the lock first.
      if (await tryTakeOver(lockPath, entry).catch(() => false)) break
    }
    if (Date.now() >= deadline) return null
    await setTimeout(25)
  }
  return async () => {
    await rm(entry, { recursive: true, force: true })
    await rmdir(lockPath).catch(() => undefined)
  }
}
