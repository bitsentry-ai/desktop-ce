import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_MODEL_PRICES, agentModelPriceKeys, findAgentModelPrice } from '@bitsentry-ce/core/features/agent-usage'
import type { ReadOnlySqliteQuery, ReadOnlySqliteResult } from '@bitsentry-ce/core/features/desktop/query-read-only-sqlite'
import {
  ANTIGRAVITY_MODEL_IDS,
  antigravityDataRoots,
  antigravityPriceModel,
  readAntigravityDatabase,
  resolveAntigravityRecords,
} from '@bitsentry-ce/coding-agents/usage/antigravity-usage-reader'
import { decodeProtobufFields } from '@bitsentry-ce/coding-agents/usage/protobuf-fields'
import { scanAntigravityUsage } from '@bitsentry-ce/coding-agents/usage/usage-scanner'
import { UsageScanCache } from '@bitsentry-ce/coding-agents/usage/usage-scan-cache'
import type { OpenCodeSqliteQuery } from '@bitsentry-ce/coding-agents/usage/opencode-usage-reader'

function varint(value: number): number[] {
  const bytes: number[] = []
  let rest = value
  do {
    const low = rest % 128
    rest = Math.floor(rest / 128)
    bytes.push(rest > 0 ? low + 128 : low)
  } while (rest > 0)
  return bytes
}

function num(field: number, value: number): number[] {
  return [...varint(field * 8), ...varint(value)]
}

function bytes(field: number, content: readonly number[]): number[] {
  return [...varint(field * 8 + 2), ...varint(content.length), ...content]
}

function text(field: number, value: string): number[] {
  return bytes(field, [...Buffer.from(value)])
}

const CALL_SECONDS = 1_773_150_000
const CALL_MS = CALL_SECONDS * 1000
const timestamp = (seconds: number) => num(1, seconds)

function usage(options: { input: number; output: number; cacheWrite?: number; cached?: number; reasoning?: number; responseId?: string; modelId?: number }): number[] {
  return [
    ...(options.modelId === undefined ? [] : num(1, options.modelId)),
    ...num(2, options.input),
    ...num(3, options.output),
    ...num(4, options.cacheWrite ?? 0),
    ...num(5, options.cached ?? 0),
    ...num(9, options.reasoning ?? 0),
    ...(options.responseId === undefined ? [] : text(11, options.responseId)),
  ]
}

function generation(options: { usage: number[]; modelName?: string; modelId?: number; seconds?: number; retries?: number[][] }): Uint8Array {
  return new Uint8Array(bytes(1, [
    ...bytes(4, options.usage),
    ...(options.modelId === undefined ? [] : num(3, options.modelId)),
    ...(options.modelName === undefined ? [] : text(19, options.modelName)),
    ...(options.seconds === undefined ? [] : bytes(9, bytes(4, timestamp(options.seconds)))),
    ...(options.retries ?? []).flatMap((retry) => bytes(17, bytes(2, retry))),
  ]))
}

function step(options: { usage: number[]; seconds?: number; modelId?: number; modelName?: string; retries?: number[][] }): Uint8Array {
  const model = [...(options.modelId === undefined ? [] : num(1, options.modelId)), ...(options.modelName === undefined ? [] : text(12, options.modelName))]
  return new Uint8Array([
    ...bytes(9, options.usage),
    ...(options.seconds === undefined ? [] : bytes(8, timestamp(options.seconds))),
    ...(model.length === 0 ? [] : bytes(24, model)),
    ...(options.retries ?? []).flatMap((retry) => bytes(28, bytes(2, retry))),
  ])
}

interface FakeDatabase {
  tables?: string[]
  generations?: Uint8Array[]
  steps?: (Uint8Array | null)[]
  trajectorySeconds?: number
}

function tableRows(database: FakeDatabase, sql: string): unknown[] {
  if (sql.includes('sqlite_master')) {
    return (database.tables ?? ['gen_metadata', 'steps', 'trajectory_metadata_blob']).map((name) => ({ name }))
  }
  if (sql.includes('FROM gen_metadata')) return (database.generations ?? []).map((data, index) => ({ row_id: index + 1, idx: index, data }))
  if (sql.includes('FROM steps')) return (database.steps ?? []).map((data, index) => ({ row_id: index + 1, idx: index, data }))
  if (sql.includes('trajectory_metadata_blob')) {
    return database.trajectorySeconds === undefined ? [] : [{ data: new Uint8Array(bytes(2, timestamp(database.trajectorySeconds))) }]
  }
  throw new Error(`unexpected query ${sql}`)
}

function fakeQuery(lookup: (dbPath: string) => FakeDatabase, queried: string[] = []): OpenCodeSqliteQuery {
  return <T>(request: ReadOnlySqliteQuery<T>): Promise<ReadOnlySqliteResult<T>> => {
    queried.push(request.dbPath)
    let rows = tableRows(lookup(request.dbPath), request.sql)
    const [after, limit] = request.parameters ?? []
    if (typeof after === 'number' && typeof limit === 'number') {
      rows = rows.filter((row) => typeof row === 'object' && row !== null && 'row_id' in row && typeof row.row_id === 'number' && row.row_id > after).slice(0, limit)
    }
    const parsed: T[] = []
    let invalidRows = 0
    for (const row of rows) {
      const result = request.row.safeParse(row)
      if (result.success) parsed.push(result.data)
      else invalidRows += 1
    }
    return Promise.resolve({ rows: parsed, invalidRows })
  }
}

const read = (database: FakeDatabase, sessionId = 'conversation-1', fallbackTimestampMs = 1_000) =>
  readAntigravityDatabase('/data/conversation-1.db', fakeQuery(() => database), { sessionId, fallbackTimestampMs })

const DAY_MS = 86_400_000

describe('decodeProtobufFields', () => {
  it('reads numbers past 2^53 as bigint and refuses a truncated message', () => {
    const big = decodeProtobufFields(new Uint8Array([8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]))
    expect(typeof big.get(1)?.[0]).toBe('bigint')
    expect(() => decodeProtobufFields(new Uint8Array(bytes(1, [1, 2, 3]).slice(0, 3)))).toThrow()
    expect(() => decodeProtobufFields(new Uint8Array([0, 1]))).toThrow()
  })
})

describe('readAntigravityDatabase and resolveAntigravityRecords', () => {
  it('counts a call seen by both its generation and its step once, with its retry on another model', async () => {
    const call = usage({ input: 100, output: 40, cacheWrite: 5, cached: 20, reasoning: 10, responseId: 'response-1' })
    const retry = usage({ modelId: 1026, input: 12, output: 3, responseId: 'retry-1' })
    const scan = await read({
      generations: [generation({ usage: call, modelName: 'Gemini 3.1 Pro (High)', seconds: CALL_SECONDS })],
      steps: [step({ usage: call, seconds: CALL_SECONDS, retries: [retry] })],
    })

    const records = resolveAntigravityRecords([scan])

    expect(records).toEqual([
      {
        provider: 'antigravity',
        timestampMs: CALL_MS,
        model: 'gemini-3.1-pro-high',
        sessionId: 'conversation-1',
        dedupeKey: 'antigravity:11:response-1',
        reportedCostUsd: null,
        uncachedInput: 100,
        cachedInput: 20,
        cacheWrite: 5,
        cacheWrite1h: 0,
        output: 40,
        priceKeys: ['gemini-3.1-pro-preview'],
      },
      expect.objectContaining({ model: 'claude-opus-4-6', uncachedInput: 12, output: 3, dedupeKey: 'antigravity:11:retry-1' }),
    ])
  })

  it('names a model-less step after its generation, and times a call with no time of its own by the conversation', async () => {
    const scan = await read({
      generations: [generation({ usage: usage({ input: 1, output: 1 }), modelName: 'Claude 4.5 Sonnet', modelId: 333 })],
      steps: [step({ usage: usage({ input: 7, output: 2 }) }), null],
      trajectorySeconds: CALL_SECONDS,
    })

    expect(resolveAntigravityRecords([scan]).map((record) => [record.model, record.uncachedInput, record.timestampMs])).toEqual([
      ['claude-sonnet-4-5', 7, CALL_MS],
      ['claude-sonnet-4-5', 1, CALL_MS],
    ])
  })

  it('learns a model name from another conversation, and merges copies of a call kept in two folders', async () => {
    const named = await read({ steps: [step({ usage: usage({ modelId: 9_999, input: 1, output: 1 }), modelId: 9_999, modelName: 'gemini-9-flash', seconds: CALL_SECONDS })] }, 'a')
    const copyA = await read({ steps: [step({ usage: usage({ modelId: 9_999, input: 50, output: 5, responseId: 'shared' }), seconds: CALL_SECONDS })] }, 'b')
    const copyB = await read({ steps: [step({ usage: usage({ modelId: 9_999, input: 50, output: 9, responseId: 'shared' }), seconds: CALL_SECONDS + 5 })] }, 'c')

    const records = resolveAntigravityRecords([named, copyA, copyB])

    expect(records.map((record) => [record.sessionId, record.model, record.output, record.timestampMs])).toEqual([
      ['a', 'gemini-9-flash', 1, CALL_MS],
      ['b', 'gemini-9-flash', 9, CALL_MS],
    ])
  })

  it('names a call it cannot place by its model id, and leaves calls before the range out', async () => {
    const scan = await read({ steps: [step({ usage: usage({ modelId: 77, input: 3, output: 1 }), seconds: CALL_SECONDS }), step({ usage: usage({ input: 3, output: 1 }), seconds: 100 })] }, 's')

    expect(resolveAntigravityRecords([scan], CALL_MS - 1).map((record) => record.model)).toEqual(['antigravity-model-77'])
  })

  it('leaves out an old call whose step copy has no time of its own, instead of counting it on the day the file changed', async () => {
    const nowMs = CALL_MS + 100 * DAY_MS
    const call = usage({ input: 10, output: 2, responseId: 'old-call' })
    const scan = await read(
      { tables: ['gen_metadata', 'steps'], generations: [generation({ usage: call, modelName: 'Gemini 3.1 Pro', seconds: CALL_SECONDS })], steps: [step({ usage: call })] },
      'old',
      nowMs,
    )

    expect(resolveAntigravityRecords([scan], nowMs - 91 * DAY_MS)).toEqual([])
    expect(resolveAntigravityRecords([scan], 0).map((record) => record.timestampMs)).toEqual([CALL_MS])
  })

  it('keeps call ids readable after the rows they came from are gone', async () => {
    const call = usage({ input: 10, output: 2, responseId: 'kept-id' })
    const rows: Uint8Array[] = []
    const database: FakeDatabase = { generations: [generation({ usage: call, seconds: CALL_SECONDS })], steps: [step({ usage: call, seconds: CALL_SECONDS })] }
    const query = fakeQuery(() => database)
    const wipingQuery: OpenCodeSqliteQuery = async (request) => {
      for (const row of rows) row.fill(0)
      const result = await query(request)
      for (const row of result.rows) {
        if (typeof row === 'object' && row !== null && 'data' in row && row.data instanceof Uint8Array) rows.push(row.data)
      }
      return result
    }

    const scan = await readAntigravityDatabase('/data/c.db', wipingQuery, { sessionId: 'c', fallbackTimestampMs: 1_000 })
    for (const row of rows) row.fill(0)

    expect(resolveAntigravityRecords([scan]).map((record) => record.dedupeKey)).toEqual(['antigravity:11:kept-id'])
  })

  it('gives nothing for a database that is not a conversation, and throws on metadata it cannot decode', async () => {
    await expect(read({ tables: ['summaries'] })).resolves.toEqual({ records: [], calls: [], models: [] })
    await expect(read({ steps: [new Uint8Array([0x4a, 0x7f, 1])] })).rejects.toThrow()
    await expect(read({ generations: [new Uint8Array(text(2, 'no metadata'))] })).rejects.toThrow()
  })
})

const ANTIGRAVITY_MODELS_WITHOUT_A_LIST_PRICE = ['claude-sonnet-4', 'claude-opus-4', 'gpt-oss-120b-medium', 'gemini-3.1-flash-image']

describe('antigravityPriceModel and antigravityDataRoots', () => {
  it('finds a list price for every model the reader can name from a model id, except the few with none', async () => {
    const models = [...new Set(ANTIGRAVITY_MODEL_IDS.values())]
    const scan = await read({ steps: [...ANTIGRAVITY_MODEL_IDS.keys()].map((modelId) => step({ usage: usage({ modelId, input: 1, output: 1 }), seconds: CALL_SECONDS })) })
    const records = resolveAntigravityRecords([scan])

    const unpriced = records
      .filter((record) => findAgentModelPrice(AGENT_MODEL_PRICES, agentModelPriceKeys(record.model, record.priceKeys)) === undefined)
      .map((record) => record.model)

    expect(new Set(records.map((record) => record.model))).toEqual(new Set(models))
    expect([...new Set(unpriced)].sort()).toEqual([...ANTIGRAVITY_MODELS_WITHOUT_A_LIST_PRICE].sort())
    expect(antigravityPriceModel('gemini-3.1-pro-high')).toBe('gemini-3.1-pro-preview')
  })

  it('prices effort and routing variants as their base model', () => {
    expect(antigravityPriceModel('gemini-3.6-flash-high')).toBe('gemini-3.6-flash')
    expect(antigravityPriceModel('gemini-3-flash-agent-a')).toBe('gemini-3.5-flash')
    expect(antigravityPriceModel('gemini-pro-orchestrator')).toBe('gemini-4-carbon')
    expect(antigravityPriceModel('gemini-3-flash')).toBe('gemini-3-flash-preview')
    expect(antigravityPriceModel('claude-opus-4-6')).toBe('claude-opus-4-6')
  })

  it('reads ANTIGRAVITY_DATA_DIR when set, and the default folders otherwise', () => {
    expect(antigravityDataRoots({ ANTIGRAVITY_DATA_DIR: ' ~/agy , /srv/agy ' }, '/home/someone')).toEqual(['/home/someone/agy', '/srv/agy'])
    expect(antigravityDataRoots({}, '/home/someone')).toContain('/home/someone/.gemini/antigravity-cli')
  })
})

describe('scanAntigravityUsage', () => {
  let home: string
  let conversations: string
  let cachePath: string
  const nowMs = CALL_MS + 3_600_000

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'antigravity-usage-'))
    conversations = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
    cachePath = path.join(home, 'cache.json')
    await mkdir(conversations, { recursive: true })
  })

  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })

  const good: FakeDatabase = { steps: [step({ usage: usage({ input: 10, output: 2, responseId: 'r1' }), modelName: 'gemini-3.1-pro', seconds: CALL_SECONDS })] }
  const fixtures = new Map<string, FakeDatabase>([
    ['good', good],
    ['broken', { steps: [new Uint8Array([0x4a, 0x7f])] }],
  ])

  it('reads each database through a private copy, leaves the folder untouched, and reuses the cache', async () => {
    const dbPath = path.join(conversations, 'session-1.db')
    await writeFile(dbPath, 'good')
    await writeFile(path.join(conversations, 'session-2.db'), 'broken')
    const queried: string[] = []
    const contents: string[] = []
    const query = fakeQuery((copyPath) => {
      const content = readFileSync(copyPath, 'utf8')
      contents.push(content)
      return fixtures.get(content) ?? {}
    }, queried)
    const context = () => ({ cache: new UsageScanCache(cachePath), env: {}, homeDir: home, nowMs })

    const first = context()
    const scan = await scanAntigravityUsage(first, query)

    expect(scan).toMatchObject({ provider: 'antigravity', found: true, scannedFiles: 2, skippedFiles: 1 })
    expect(scan.records.map((record) => [record.sessionId, record.model, record.uncachedInput])).toEqual([['session-1', 'gemini-3.1-pro', 10]])
    expect(queried.length).toBeGreaterThan(0)
    expect(queried.some((queriedPath) => queriedPath.startsWith(conversations))).toBe(false)
    expect((await readdir(conversations)).sort()).toEqual(['session-1.db', 'session-2.db'])

    await first.cache.persist()
    contents.length = 0
    const second = context()
    await second.cache.load()
    const again = await scanAntigravityUsage(second, query)
    expect(again.records).toEqual(scan.records)
    expect(new Set(contents)).toEqual(new Set(['broken']))
  })

  it('skips a database last written before the longest range, and reports a missing folder', async () => {
    const old = path.join(conversations, 'old.db')
    await writeFile(old, 'good')
    const longAgo = new Date(nowMs - 100 * 86_400_000)
    await utimes(old, longAgo, longAgo)
    const queried: string[] = []

    const scan = await scanAntigravityUsage({ cache: new UsageScanCache(cachePath), env: {}, homeDir: home, nowMs }, fakeQuery(() => good, queried))
    const missing = await scanAntigravityUsage({ cache: new UsageScanCache(cachePath), env: {}, homeDir: path.join(home, 'nobody'), nowMs }, fakeQuery(() => good))

    expect(scan).toMatchObject({ found: true, scannedFiles: 0, records: [] })
    expect(queried).toEqual([])
    expect(missing).toMatchObject({ found: false, scannedFiles: 0 })
  })
})
