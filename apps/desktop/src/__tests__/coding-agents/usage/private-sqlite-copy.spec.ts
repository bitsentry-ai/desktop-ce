import { appendFile, copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { queryReadOnlySqlite } from '@bitsentry-ce/core/features/desktop/query-read-only-sqlite'
import { withPrivateSqliteCopy } from '@bitsentry-ce/coding-agents/usage/with-private-sqlite-copy'

let folder: string
let dbPath: string

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'private-sqlite-copy-'))
  dbPath = path.join(folder, 'other-tool.db')
})

afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
})

describe('withPrivateSqliteCopy', () => {
  it('reads rows still in the write-ahead log and leaves the other tool folder as it was', async () => {
    const writer = new Database(dbPath)
    try {
      writer.pragma('journal_mode = WAL')
      writer.pragma('wal_autocheckpoint = 0')
      writer.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)')
      writer.prepare('INSERT INTO item (id, name) VALUES (?, ?)').run(1, 'only in the log')
      const before = (await readdir(folder)).sort()

      const result = await withPrivateSqliteCopy(dbPath, (copyPath) =>
        queryReadOnlySqlite({ dbPath: copyPath, sql: 'SELECT id, name FROM item', row: z.object({ id: z.number(), name: z.string() }) }),
      )

      expect(before).toContain('other-tool.db-wal')
      expect(result).toEqual({ rows: [{ id: 1, name: 'only in the log' }], invalidRows: 0 })
      expect((await readdir(folder)).sort()).toEqual(before)
    } finally {
      writer.close()
    }
  })

  it('copies again when the database changed during the copy, and refuses one that keeps changing', async () => {
    await writeFile(dbPath, 'first')
    await writeFile(`${dbPath}-wal`, 'log')
    let copies = 0
    const changingOnce = async (source: string, target: string): Promise<void> => {
      await copyFile(source, target)
      copies += 1
      if (copies === 1) await appendFile(`${dbPath}-wal`, ' and more')
    }

    const read = await withPrivateSqliteCopy(dbPath, (copyPath) => readFile(`${copyPath}-wal`, 'utf8'), changingOnce)

    expect(read).toBe('log and more')

    let used = false
    const alwaysChanging = async (source: string, target: string): Promise<void> => {
      await copyFile(source, target)
      await appendFile(dbPath, '!')
    }
    await expect(
      withPrivateSqliteCopy(
        dbPath,
        () => {
          used = true
          return Promise.resolve()
        },
        alwaysChanging,
      ),
    ).rejects.toThrow('kept changing')
    expect(used).toBe(false)
  })
})
