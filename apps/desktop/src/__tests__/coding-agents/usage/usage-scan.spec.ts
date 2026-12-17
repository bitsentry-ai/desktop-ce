import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CodingAgentsSettingsStore } from '@bitsentry-ce/coding-agents/coding-agents-provider.service'
import { AgentUsageService } from '@bitsentry-ce/coding-agents/usage/agent-usage.service'
import { claudeCodeUsageReader } from '@bitsentry-ce/coding-agents/usage/claude-code-usage-reader'
import type { OpenCodeSqliteQuery } from '@bitsentry-ce/coding-agents/usage/opencode-usage-reader'
import { readCompleteLines } from '@bitsentry-ce/coding-agents/usage/read-complete-lines'
import { UsageAccessStore } from '@bitsentry-ce/coding-agents/usage/usage-access-store'
import { UsageScanCache } from '@bitsentry-ce/coding-agents/usage/usage-scan-cache'
import { scanOpenCodeUsage, scanTranscriptUsage } from '@bitsentry-ce/coding-agents/usage/usage-scanner'

function claudeLine(id: string, output: number): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'session-1',
    requestId: `req_${id}`,
    timestamp: '2026-03-10T15:00:00.000Z',
    message: { id, model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: output } },
  })
}

function memorySettings(): CodingAgentsSettingsStore & { values: Map<string, string> } {
  const values = new Map<string, string>()
  return {
    values,
    setting: {
      findUnique: ({ where }) => Promise.resolve(values.has(where.key) ? { value: values.get(where.key) } : null),
      upsert: ({ where, create }) => {
        values.set(where.key, create.value)
        return Promise.resolve({ value: create.value })
      },
    },
  }
}

const neverQuery: OpenCodeSqliteQuery = () => Promise.reject(new Error('OpenCode was read without consent'))

let home: string
let transcript: string
let cachePath: string

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'agent-usage-'))
  const project = path.join(home, '.claude', 'projects', 'project-a')
  await mkdir(project, { recursive: true })
  transcript = path.join(project, 'session-1.jsonl')
  await writeFile(transcript, `${claudeLine('msg_1', 5)}\n${claudeLine('msg_2', 7)}\n`)
  cachePath = path.join(home, 'user-data', 'agent-usage', 'usage-scan-cache-v1.json')
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const NOW_MS = Date.parse('2026-03-10T20:00:00.000Z')

function context(cache: UsageScanCache, env: NodeJS.ProcessEnv = {}) {
  return { cache, env, homeDir: home, nowMs: NOW_MS }
}

describe('scanTranscriptUsage with the file cache', () => {
  it('reuses the cached result while a file keeps its size and modified time', async () => {
    const fixedSeconds = 1_773_000_000
    await utimes(transcript, fixedSeconds, fixedSeconds)
    const cache = new UsageScanCache(cachePath)
    await cache.load()
    const first = await scanTranscriptUsage(claudeCodeUsageReader, context(cache))
    await writeFile(transcript, `${claudeLine('msg_1', 6)}\n${claudeLine('msg_2', 8)}\n`)
    await utimes(transcript, fixedSeconds, fixedSeconds)

    const second = await scanTranscriptUsage(claudeCodeUsageReader, context(cache))

    expect(first.records.map((record) => record.output)).toEqual([5, 7])
    expect(second.records.map((record) => record.output)).toEqual([5, 7])
  })

  it('reads a file again once it changed', async () => {
    const cache = new UsageScanCache(cachePath)
    await cache.load()
    await scanTranscriptUsage(claudeCodeUsageReader, context(cache))
    await writeFile(transcript, `${claudeLine('msg_1', 5)}\n${claudeLine('msg_2', 7)}\n${claudeLine('msg_3', 9)}\n`)

    const scan = await scanTranscriptUsage(claudeCodeUsageReader, context(cache))

    expect(scan.records.map((record) => record.output)).toEqual([5, 7, 9])
  })

  it('does not read a line the CLI is still writing', async () => {
    await writeFile(transcript, `${claudeLine('msg_1', 5)}\n${claudeLine('msg_2', 7).slice(0, 40)}`)
    const cache = new UsageScanCache(cachePath)
    await cache.load()

    const scan = await scanTranscriptUsage(claudeCodeUsageReader, context(cache))

    expect(scan.records).toHaveLength(1)
    expect(scan.skippedRecords).toBe(0)
  })

  it('keeps results across restarts and forgets a deleted file', async () => {
    const cache = new UsageScanCache(cachePath)
    await cache.load()
    await scanTranscriptUsage(claudeCodeUsageReader, context(cache))
    await cache.persist()
    const info = await stat(transcript)
    const stamp = `${String(info.size)}:${String(info.mtimeMs)}`

    const restarted = new UsageScanCache(cachePath)
    await restarted.load()
    expect(restarted.get(await realpath(transcript), stamp)?.records).toHaveLength(2)

    await rm(transcript)
    const scan = await scanTranscriptUsage(claudeCodeUsageReader, context(restarted))
    await restarted.persist()

    expect(scan.records).toEqual([])
    expect(await readFile(cachePath, 'utf8')).not.toContain('session-1.jsonl')
  })
})

describe('scanTranscriptUsage on large or changing history', () => {
  it('skips files last changed before the longest range the page offers', async () => {
    const old = (NOW_MS - 100 * 86_400_000) / 1000
    await utimes(transcript, old, old)
    const cache = new UsageScanCache(cachePath)

    const scan = await scanTranscriptUsage(claudeCodeUsageReader, context(cache))

    expect(scan).toMatchObject({ found: true, records: [], scannedFiles: 0, skippedFiles: 0 })
  })

  it('reads the rest when one folder cannot be opened', async () => {
    const locked = path.join(home, '.claude', 'projects', 'locked')
    await mkdir(locked)
    await writeFile(path.join(locked, 'hidden.jsonl'), `${claudeLine('msg_9', 1)}\n`)
    await chmod(locked, 0o000)
    try {
      const scan = await scanTranscriptUsage(claudeCodeUsageReader, context(new UsageScanCache(cachePath)))

      expect(scan.records.map((record) => record.output)).toEqual(expect.arrayContaining([5, 7]))
      expect(scan.skippedFiles).toBe(0)
    } finally {
      await chmod(locked, 0o700)
    }
  })

  it('counts a file it could not read once, so a provider whose every file failed reads as failed', async () => {
    const broken = { ...claudeCodeUsageReader, createParser: () => ({ parseLine: (): never => { throw new Error('unreadable') } }) }

    const scan = await scanTranscriptUsage(broken, context(new UsageScanCache(cachePath)))

    expect(scan).toMatchObject({ found: true, scannedFiles: 1, skippedFiles: 1 })
  })

  it('forgets cached results for files older than the longest range the page offers', async () => {
    const cache = new UsageScanCache(cachePath)
    await scanTranscriptUsage(claudeCodeUsageReader, context(cache))
    const old = (NOW_MS - 100 * 86_400_000) / 1000
    await utimes(transcript, old, old)

    await scanTranscriptUsage(claudeCodeUsageReader, context(cache))
    await cache.persist()

    expect(await readFile(cachePath, 'utf8')).not.toContain('session-1.jsonl')
  })

  it('skips a line too long to read and keeps reading after it', async () => {
    const file = path.join(home, 'long.jsonl')
    await writeFile(file, `short "usage"\n${'x'.repeat(5_000)} "usage"\nlast "usage"\n`)
    const lines: (string | null)[] = []

    for await (const line of readCompleteLines(file, ['"usage"'], 1_024)) lines.push(line)

    expect(lines).toEqual(['short "usage"', null, 'last "usage"'])
  })
})

describe('UsageScanCache on disk', () => {
  it('saves overlapping writes in order and leaves no temporary files', async () => {
    const cache = new UsageScanCache(cachePath)
    await cache.load()
    cache.set('/a.jsonl', { provider: 'claude_code', stamp: '1', records: [], skippedRecords: 0 })
    const first = cache.persist()
    cache.set('/b.jsonl', { provider: 'claude_code', stamp: '2', records: [], skippedRecords: 0 })
    await Promise.all([first, cache.persist()])

    const restarted = new UsageScanCache(cachePath)
    await restarted.load()
    expect(restarted.get('/a.jsonl', '1')).toBeDefined()
    expect(restarted.get('/b.jsonl', '2')).toBeDefined()
    expect((await readdir(path.dirname(cachePath))).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('removes its temporary file when the save fails, and starts over from a broken cache file', async () => {
    await mkdir(path.join(cachePath, 'blocker'), { recursive: true })
    const cache = new UsageScanCache(cachePath)
    cache.set('/a.jsonl', { provider: 'claude_code', stamp: '1', records: [], skippedRecords: 0 })
    await cache.persist()
    expect((await readdir(path.dirname(cachePath))).filter((name) => name.endsWith('.tmp'))).toEqual([])

    await rm(cachePath, { recursive: true })
    await writeFile(cachePath, '{"version":1,"files":')
    const broken = new UsageScanCache(cachePath)
    await broken.load()
    const scan = await scanTranscriptUsage(claudeCodeUsageReader, context(broken))
    expect(scan.records).toHaveLength(2)
  })
})

describe('scanOpenCodeUsage', () => {
  async function openCodeHome() {
    const dataHome = path.join(home, 'data')
    await mkdir(path.join(dataHome, 'opencode'), { recursive: true })
    const dbPath = path.join(dataHome, 'opencode', 'opencode.db')
    await writeFile(dbPath, 'db')
    return { env: { XDG_DATA_HOME: dataHome }, dbPath }
  }

  function countingQuery(fail = false) {
    const state = { reads: 0 }
    const query: OpenCodeSqliteQuery = async (request) => {
      if (fail) throw new Error('database is locked')
      if (request.sql.includes('pragma_table_info')) {
        state.reads += 1
        const rows = ['data', 'session_id'].map((column_name) => ({ table_name: 'message', column_name }))
        return { rows: rows.map((row) => request.row.parse(row)), invalidRows: 0 }
      }
      return { rows: [], invalidRows: 0 }
    }
    return { query, state }
  }

  it('reuses a database read until the database or its log changes, and forgets a deleted one', async () => {
    const { env, dbPath } = await openCodeHome()
    const cache = new UsageScanCache(cachePath)
    const { query, state } = countingQuery()

    await scanOpenCodeUsage(context(cache, env), query)
    await scanOpenCodeUsage(context(cache, env), query)
    expect(state.reads).toBe(1)

    await writeFile(`${dbPath}-wal`, 'log')
    await scanOpenCodeUsage(context(cache, env), query)
    expect(state.reads).toBe(2)

    await rm(dbPath)
    const scan = await scanOpenCodeUsage(context(cache, env), query)
    expect(scan).toMatchObject({ found: false, scannedFiles: 0 })
    expect(cache.get(dbPath, 'any')).toBeUndefined()
  })

  it("reads a private copy, so nothing is opened or created in OpenCode's own folder", async () => {
    const { env, dbPath } = await openCodeHome()
    const opened: string[] = []
    const { query } = countingQuery()
    const recordingQuery: OpenCodeSqliteQuery = (request) => {
      opened.push(request.dbPath)
      return query(request)
    }

    await scanOpenCodeUsage(context(new UsageScanCache(cachePath), env), recordingQuery)

    expect(opened.length).toBeGreaterThan(0)
    expect(opened.filter((openedPath) => openedPath.startsWith(path.dirname(dbPath)))).toEqual([])
    expect(await readdir(path.dirname(dbPath))).toEqual(['opencode.db'])
  })

  it('counts a database it cannot read as skipped', async () => {
    const { env } = await openCodeHome()

    const scan = await scanOpenCodeUsage(context(new UsageScanCache(cachePath), env), countingQuery(true).query)

    expect(scan).toMatchObject({ found: true, scannedFiles: 1, skippedFiles: 1 })
  })

  it('counts a database it cannot even look at once, as both scanned and skipped', async () => {
    const { env, dbPath } = await openCodeHome()
    const folder = path.dirname(dbPath)
    await chmod(folder, 0o600)
    try {
      const scan = await scanOpenCodeUsage(context(new UsageScanCache(cachePath), env), countingQuery(true).query)

      expect(scan).toMatchObject({ found: true, scannedFiles: 1, skippedFiles: 1 })
    } finally {
      await chmod(folder, 0o700)
    }
  })
})

describe('UsageAccessStore', () => {
  it('keeps every change when two providers are turned on at once', async () => {
    const settings = memorySettings()
    const store = new UsageAccessStore(settings)

    await Promise.all([store.set('claude_code', true), store.set('codex', true)])

    expect(JSON.parse(settings.values.get('agent_usage_access') ?? '{}')).toMatchObject({ claude_code: true, codex: true })
    expect(await new UsageAccessStore(settings).get()).toMatchObject({ claude_code: true, codex: true })
  })

  it('keeps the saved switches when the stored setting also names an agent this build does not know', async () => {
    const settings = memorySettings()
    settings.values.set(
      'agent_usage_access',
      JSON.stringify({ claude_code: true, codex: true, opencode: false, cursor: false, future_agent: true }),
    )

    expect(await new UsageAccessStore(settings).get()).toEqual({
      claude_code: true,
      codex: true,
      opencode: false,
      antigravity: false,
    })
  })
})

describe('AgentUsageService with overlapping reads', () => {
  it('reads each database once for two summaries asked for at the same time', async () => {
    const dataHome = path.join(home, 'data')
    await mkdir(path.join(dataHome, 'opencode'), { recursive: true })
    await writeFile(path.join(dataHome, 'opencode', 'opencode.db'), 'db')
    const settings = memorySettings()
    settings.values.set('agent_usage_access', JSON.stringify({ opencode: true }))
    let reads = 0
    const query: OpenCodeSqliteQuery = async (request) => {
      if (request.sql.includes('pragma_table_info')) reads += 1
      await new Promise((resolve) => setTimeout(resolve, 20))
      return { rows: [], invalidRows: 0 }
    }
    const usage = new AgentUsageService({
      access: new UsageAccessStore(settings),
      cache: new UsageScanCache(cachePath),
      env: { XDG_DATA_HOME: dataHome },
      homeDir: home,
      querySqlite: query,
      now: () => NOW_MS,
    })

    const [first, second] = await Promise.all([
      usage.getSummary({ range: '7d', timeZone: 'UTC' }),
      usage.getSummary({ range: '30d', timeZone: 'UTC' }),
    ])

    expect(reads).toBe(1)
    expect(first.sources.find((source) => source.provider === 'opencode')?.status).toBe('ok')
    expect(second.sources.find((source) => source.provider === 'opencode')?.status).toBe('ok')
  })
})

describe('AgentUsageService', () => {
  function service(settings: CodingAgentsSettingsStore, query: OpenCodeSqliteQuery = neverQuery) {
    return new AgentUsageService({
      access: new UsageAccessStore(settings),
      cache: new UsageScanCache(cachePath),
      env: {},
      homeDir: home,
      querySqlite: query,
      now: () => Date.parse('2026-03-10T20:00:00.000Z'),
    })
  }

  it('reads nothing for a provider the user has not allowed', async () => {
    const summary = await service(memorySettings()).getSummary({ range: '7d', timeZone: 'America/New_York' })

    expect(summary.buckets).toEqual([])
    expect(summary.sources.map((source) => [source.provider, source.status, source.scannedFiles])).toEqual([
      ['claude_code', 'not_allowed', 0],
      ['codex', 'not_allowed', 0],
      ['opencode', 'not_allowed', 0],
      ['antigravity', 'not_allowed', 0],
    ])
    await expect(stat(cachePath)).rejects.toThrow()
  })

  it('sums an allowed provider and says why the others have nothing', async () => {
    const settings = memorySettings()
    const usage = service(settings)
    await usage.setAccess('claude_code', true)
    await usage.setAccess('antigravity', true)

    const summary = await usage.getSummary({ range: '7d', timeZone: 'America/New_York' })

    expect(summary).toMatchObject({ range: '7d', resolution: 'day', timeZone: 'America/New_York', readAt: '2026-03-10T20:00:00.000Z' })
    expect(summary.buckets).toEqual([
      expect.objectContaining({ start: '2026-03-10T04:00:00.000Z', provider: 'claude_code', records: 2 }),
    ])
    expect(summary.sources).toEqual([
      { provider: 'claude_code', status: 'ok', sessions: 1, scannedFiles: 1, skippedFiles: 0 },
      expect.objectContaining({ provider: 'codex', status: 'not_allowed' }),
      expect.objectContaining({ provider: 'opencode', status: 'not_allowed' }),
      expect.objectContaining({ provider: 'antigravity', status: 'not_found', notice: { code: 'usage_history_not_found' } }),
    ])
    expect(JSON.parse(settings.values.get('agent_usage_access') ?? '{}')).toMatchObject({ claude_code: true, codex: false })
  })

  it('reports history it could not find, and lines it could not read', async () => {
    await writeFile(transcript, `${claudeLine('msg_1', 5)}\n{"type":"assistant","message":{"usage":{}}}\n`)
    const usage = service(memorySettings())
    await usage.setAccess('claude_code', true)
    await usage.setAccess('codex', true)

    const summary = await usage.getSummary({ range: '24h', timeZone: 'UTC' })

    expect(summary.sources[0]).toMatchObject({ status: 'partial', notice: { code: 'usage_records_skipped', count: 1 } })
    expect(summary.sources[1]).toMatchObject({ status: 'not_found', notice: { code: 'usage_history_not_found' } })
  })
})
