import path from 'path'
import { access, copyFile, mkdir, readdir, unlink } from 'fs/promises'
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
  return new Date().toISOString().replace(/[:.]/g, '-')
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/** The snapshots of the database, newest first. The date in the name sorts them. */
export async function listDatabaseSnapshots(): Promise<string[]> {
  const directory = getBackupDirectory()
  if (!(await pathExists(directory))) return []
  const names = (await readdir(directory)).filter((name) => name.endsWith('.sqlite'))
  return names.sort().reverse().map((name) => path.join(directory, name))
}

export async function createDatabaseSnapshot(databasePath: string): Promise<string | null> {
  if (!(await pathExists(databasePath))) {
    return null
  }

  const backupDir = getBackupDirectory()
  await mkdir(backupDir, { recursive: true })

  const backupPath = path.join(
    backupDir,
    `bitsentry-${getTimestampSuffix()}.sqlite`,
  )
  await copyFile(databasePath, backupPath)
  const stale = (await listDatabaseSnapshots()).slice(BACKUP_RETENTION_COUNT)
  await Promise.all(stale.map((snapshot) => unlink(snapshot)))
  log.info(`[database] Created backup snapshot: ${backupPath}`)
  return backupPath
}

export async function restoreDatabaseSnapshot(
  backupPath: string,
  databasePath: string,
): Promise<void> {
  await copyFile(backupPath, databasePath)
  log.warn(`[database] Restored database from snapshot: ${backupPath}`)
}
