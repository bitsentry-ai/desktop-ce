import path from 'path'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, rename, rm } from 'fs/promises'
import type { DbClient } from '@bitsentry-ce/core/features/desktop/desktop-database-client'
import log from './cli-log.js'
import { getRuntimeUserDataPath } from './runtime-paths.js'

const BACKUP_RETENTION_COUNT = 5

function getBackupDirectory(): string {
  return path.join(getRuntimeUserDataPath(), 'db-backups')
}

export function isDatabaseBackupEnabled(): boolean {
  return (process.env.BITSENTRY_ENABLE_DB_BACKUPS ?? '').trim().toLowerCase() === 'true'
}

function getTimestampSuffix(): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(process.pid)}`
}

/** Every copy that this app made of the database: its backups, and the databases that a backup replaced. */
export async function listDatabaseCopies(databasePath: string): Promise<string[]> {
  const listFiles = async (directory: string, name: RegExp) =>
    (existsSync(directory) ? await readdir(directory) : []).filter((file) => name.test(file)).map((file) => path.join(directory, file))
  return [
    ...await listFiles(getBackupDirectory(), /\.sqlite(\.partial)?$/),
    ...await listFiles(path.dirname(databasePath), /\.before-restore-[\dTZ-]+(\.partial)?$/),
  ]
}

async function pruneBackupSnapshots(backupDir: string, newest: string): Promise<void> {
  // The time is in the name. An unfinished copy goes once it is older than the snapshots that are kept.
  const names = (await readdir(backupDir)).filter((name) => /^bitsentry-.*\.sqlite(\.partial)?$/.test(name)).sort()
  const oldestKept = names.filter((name) => name.endsWith('.sqlite')).at(-BACKUP_RETENTION_COUNT) ?? ''
  // After the clock went back, the newest one can have the oldest name.
  const stale = names.filter((name) => name < oldestKept && name !== path.basename(newest))
  // Another process may remove the same ones.
  await Promise.all(stale.map((name) => rm(path.join(backupDir, name), { force: true })))
}

/** Copies the open database, and gives the copy its real name only once it is complete. */
async function copyOpenDatabase(client: DbClient, destination: string): Promise<void> {
  const partialPath = `${destination}.partial`
  try {
    await client.$backup(partialPath)
    await chmod(partialPath, 0o600)
    await rename(partialPath, destination)
  } catch (error) {
    await rm(partialPath, { force: true })
    throw error
  }
}

export async function createDatabaseSnapshot(client: DbClient): Promise<string> {
  const backupDir = getBackupDirectory()
  await mkdir(backupDir, { recursive: true, mode: 0o700 })

  const backupPath = path.join(
    backupDir,
    `bitsentry-${getTimestampSuffix()}.sqlite`,
  )
  await copyOpenDatabase(client, backupPath)
  await pruneBackupSnapshots(backupDir, backupPath)
  log.info(`[database] Created backup snapshot: ${backupPath}`)
  return backupPath
}

/**
 * Moves a snapshot to `databasePath` and closes `client`. Returns where the replaced
 * database is kept. A complete database is at `databasePath` at every moment.
 */
export async function restoreDatabaseSnapshot(
  client: DbClient,
  backupPath: string,
  databasePath: string,
): Promise<string> {
  // Fails while another process has the database open, and folds the write-ahead log into the one file.
  await client.$executeRawUnsafe('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; COMMIT')
  const keptPath = `${databasePath}.before-restore-${getTimestampSuffix()}`
  await copyOpenDatabase(client, keptPath)
  // Windows cannot replace an open file. Elsewhere the lock keeps other processes out until the swap is done.
  if (process.platform === 'win32') await client.$disconnect()
  await rename(backupPath, databasePath)
  await client.$disconnect()
  log.warn(`[database] Restored database from snapshot: ${backupPath}. Kept the replaced database: ${keptPath}`)
  return keptPath
}
