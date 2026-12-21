import { constants } from 'node:fs'
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const COPY_ATTEMPTS = 3

type CopySqliteFile = (source: string, target: string) => Promise<void>

export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function cloneFile(source: string, target: string): Promise<void> {
  return copyFile(source, target, constants.COPYFILE_FICLONE)
}

async function fileState(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath)
    return `${String(info.size)}:${String(info.mtimeMs)}`
  } catch (error) {
    if (isMissing(error)) return 'missing'
    throw error
  }
}

async function databaseState(dbPath: string): Promise<string> {
  const walPath = `${dbPath}-wal`
  return `${await fileState(dbPath)}|${await fileState(walPath)}`
}

async function copyDatabase(dbPath: string, copyPath: string, copy: CopySqliteFile): Promise<void> {
  await rm(`${copyPath}-wal`, { force: true })
  await copy(dbPath, copyPath)
  await copy(`${dbPath}-wal`, `${copyPath}-wal`).catch((error: unknown) => {
    if (!isMissing(error)) throw error
  })
}

/**
 * Runs `use` on a copy of another program's SQLite database and its
 * write-ahead log, in a private temporary folder that is removed afterwards.
 * Opening a database in write-ahead log mode creates files next to it, even
 * read-only; reading a copy leaves the program's folder untouched. A copy
 * taken while the program wrote to either file is taken again, a few times;
 * then it throws and `use` never runs.
 */
export async function withPrivateSqliteCopy<T>(
  dbPath: string,
  use: (copyPath: string) => Promise<T>,
  copy: CopySqliteFile = cloneFile,
): Promise<T> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-usage-'))
  try {
    const copyPath = path.join(directory, 'history.db')
    for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt += 1) {
      const before = await databaseState(dbPath)
      await copyDatabase(dbPath, copyPath, copy)
      if ((await databaseState(dbPath)) === before) return await use(copyPath)
    }
    throw new Error(`${dbPath} kept changing while it was copied, so it was not read. Nothing was changed.`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
