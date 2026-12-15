import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AgentProviderKey, AgentUsageRecord } from '@bitsentry-ce/core/features/agent-usage'
import { codingAgentsLogger as log } from '../logger.js'
import {
  antigravityDataRoots,
  readAntigravityDatabase,
  resolveAntigravityRecords,
  type AntigravityDatabaseScan,
} from './antigravity-usage-reader.js'
import { readCompleteLines } from './read-complete-lines.js'
import type { TranscriptUsageReader } from './transcript-usage-reader.js'
import {
  isOpenCodeDatabaseName,
  openCodeDataDirectory,
  readOpenCodeDatabase,
  type OpenCodeSqliteQuery,
} from './opencode-usage-reader.js'
import type { UsageFileScan, UsageScanCache } from './usage-scan-cache.js'
import { withPrivateSqliteCopy } from './with-private-sqlite-copy.js'

const FILE_SCAN_CONCURRENCY = 4
const DAY_MS = 86_400_000
const LONGEST_RANGE_DAYS_PLUS_TIME_ZONE_DAY = 91

/** Everything read for one provider, before deduplication and the time window. */
export interface ProviderUsageScan {
  provider: AgentProviderKey
  found: boolean
  records: AgentUsageRecord[]
  scannedFiles: number
  skippedFiles: number
  skippedRecords: number
}

export interface UsageScanContext {
  cache: UsageScanCache
  env: NodeJS.ProcessEnv
  homeDir: string
  nowMs: number
}

function historyCutoffMs(context: UsageScanContext): number {
  return context.nowMs - LONGEST_RANGE_DAYS_PLUS_TIME_ZONE_DAY * DAY_MS
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory()
  } catch {
    return false
  }
}

async function listFiles(directory: string, accept: (fileName: string) => boolean): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  return entries.filter((entry) => entry.isFile() && accept(entry.name)).map((entry) => path.join(directory, entry.name))
}

async function walkFiles(root: string, accept: (fileName: string) => boolean): Promise<string[]> {
  const files: string[] = []
  const pending = [root]
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
      if (directory === root) throw error
      log.warn('[agent-usage] Skipped a history folder it could not open', { error: String(error) })
      return []
    })
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) pending.push(entryPath)
      else if (entry.isFile() && accept(entry.name)) files.push(entryPath)
    }
  }
  return files
}

async function forEachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next]
      next += 1
      await run(item)
    }
  })
  await Promise.all(workers)
}

function appendRecords(target: AgentUsageRecord[], source: readonly AgentUsageRecord[]): void {
  for (const record of source) target.push(record)
}

function fileStamp(size: number, mtimeMs: number): string {
  return `${String(size)}:${String(mtimeMs)}`
}

async function scanTranscriptFile(
  reader: TranscriptUsageReader,
  filePath: string,
  stamp: string,
): Promise<UsageFileScan> {
  const parser = reader.createParser()
  const records: AgentUsageRecord[] = []
  let skippedRecords = 0
  for await (const line of readCompleteLines(filePath, reader.markers)) {
    const parsed = line === null ? null : parser.parseLine(line)
    if (parsed === null) skippedRecords += 1
    else appendRecords(records, parsed)
  }
  return { provider: reader.provider, stamp, records, skippedRecords }
}

/** Reads a provider's JSON Lines transcripts, reusing cached results for files that did not change. */
export async function scanTranscriptUsage(
  reader: TranscriptUsageReader,
  context: UsageScanContext,
): Promise<ProviderUsageScan> {
  const scan: ProviderUsageScan = {
    provider: reader.provider,
    found: false,
    records: [],
    scannedFiles: 0,
    skippedFiles: 0,
    skippedRecords: 0,
  }
  const files = new Set<string>()
  for (const root of reader.roots(context.env, context.homeDir)) {
    if (!(await isDirectory(root))) continue
    scan.found = true
    const listed = await walkFiles(root, (name) => name.endsWith('.jsonl'))
    const resolved = await Promise.all(listed.map((filePath) => realpath(filePath).catch(() => filePath)))
    for (const filePath of resolved) files.add(filePath)
  }

  const cutoffMs = historyCutoffMs(context)
  const recent = new Set<string>()
  await forEachLimited([...files], FILE_SCAN_CONCURRENCY, async (filePath) => {
    try {
      const info = await stat(filePath).catch((error: unknown) => {
        if (isMissing(error)) return undefined
        throw error
      })
      if (info === undefined || info.mtimeMs < cutoffMs) return
      recent.add(filePath)
      const stamp = fileStamp(info.size, info.mtimeMs)
      let result = context.cache.get(filePath, stamp)
      if (result === undefined) {
        result = await scanTranscriptFile(reader, filePath, stamp)
        context.cache.set(filePath, result)
      }
      scan.scannedFiles += 1
      appendRecords(scan.records, result.records)
      scan.skippedRecords += result.skippedRecords
    } catch (error) {
      if (isMissing(error)) return
      scan.scannedFiles += 1
      scan.skippedFiles += 1
      log.warn('[agent-usage] Skipped a history file it could not read', {
        provider: reader.provider,
        error: String(error),
      })
    }
  })
  context.cache.retain(reader.provider, recent)
  return scan
}

async function databaseState(dbPath: string): Promise<{ stamp: string; mtimeMs: number }> {
  const database = await stat(dbPath)
  const wal = await stat(`${dbPath}-wal`).catch(() => undefined)
  return {
    stamp: [database.size, database.mtimeMs, wal?.size ?? 0, wal?.mtimeMs ?? 0].map(String).join(':'),
    mtimeMs: Math.max(database.mtimeMs, wal?.mtimeMs ?? 0),
  }
}

async function databaseStamp(dbPath: string): Promise<string> {
  return (await databaseState(dbPath)).stamp
}

/** Reads every OpenCode database read-only, reusing cached results while the database and its write-ahead log are unchanged. */
export async function scanOpenCodeUsage(
  context: UsageScanContext,
  query: OpenCodeSqliteQuery,
): Promise<ProviderUsageScan> {
  const scan: ProviderUsageScan = {
    provider: 'opencode',
    found: false,
    records: [],
    scannedFiles: 0,
    skippedFiles: 0,
    skippedRecords: 0,
  }
  const directory = openCodeDataDirectory(context.env, context.homeDir)
  if (!(await isDirectory(directory))) return scan
  const databases = await listFiles(directory, isOpenCodeDatabaseName)
  scan.found = databases.length > 0
  const sinceMs = historyCutoffMs(context)
  for (const dbPath of databases) {
    try {
      const stamp = await databaseStamp(dbPath).catch((error: unknown) => {
        if (isMissing(error)) return undefined
        throw error
      })
      if (stamp === undefined) continue
      let result = context.cache.get(dbPath, stamp)
      if (result === undefined) {
        const read = await withPrivateSqliteCopy(dbPath, (copyPath) => readOpenCodeDatabase(copyPath, query, sinceMs))
        result = { provider: 'opencode', stamp, records: read.records, skippedRecords: read.skippedRecords }
        context.cache.set(dbPath, result)
      }
      scan.scannedFiles += 1
      appendRecords(scan.records, result.records)
      scan.skippedRecords += result.skippedRecords
    } catch (error) {
      scan.scannedFiles += 1
      scan.skippedFiles += 1
      log.warn('[agent-usage] Skipped an OpenCode database it could not read', { error: String(error) })
    }
  }
  context.cache.retain('opencode', new Set(databases))
  return scan
}

async function antigravityDatabases(context: UsageScanContext): Promise<{ found: boolean; databases: string[] }> {
  let found = false
  const databases = new Set<string>()
  for (const root of antigravityDataRoots(context.env, context.homeDir)) {
    if (!(await isDirectory(root))) continue
    found = true
    const conversations = path.join(root, 'conversations')
    const directory = (await isDirectory(conversations)) ? conversations : root
    for (const dbPath of await walkFiles(directory, (name) => name.endsWith('.db'))) {
      databases.add(await realpath(dbPath).catch(() => dbPath))
    }
  }
  return { found, databases: [...databases] }
}

/**
 * Reads Antigravity's conversation databases, each through a private copy, and
 * merges calls copied between them. A database unchanged since the last scan
 * is not read again; one last written before the longest range is skipped.
 */
export async function scanAntigravityUsage(
  context: UsageScanContext,
  query: OpenCodeSqliteQuery,
): Promise<ProviderUsageScan> {
  const { found, databases } = await antigravityDatabases(context)
  const scan: ProviderUsageScan = {
    provider: 'antigravity',
    found,
    records: [],
    scannedFiles: 0,
    skippedFiles: 0,
    skippedRecords: 0,
  }
  const sinceMs = historyCutoffMs(context)
  const recent = new Set<string>()
  const databaseScans = new Map<string, AntigravityDatabaseScan>()
  await forEachLimited(databases, FILE_SCAN_CONCURRENCY, async (dbPath) => {
    try {
      const state = await databaseState(dbPath).catch((error: unknown) => {
        if (isMissing(error)) return undefined
        throw error
      })
      if (state === undefined || state.mtimeMs < sinceMs) return
      recent.add(dbPath)
      const cached = context.cache.get(dbPath, state.stamp)
      let read: AntigravityDatabaseScan
      if (cached?.antigravity === undefined) {
        read = await withPrivateSqliteCopy(dbPath, (copyPath) =>
          readAntigravityDatabase(copyPath, query, {
            sessionId: path.basename(dbPath, '.db'),
            fallbackTimestampMs: state.mtimeMs,
          }),
        )
        context.cache.set(dbPath, {
          provider: 'antigravity',
          stamp: state.stamp,
          records: read.records,
          skippedRecords: 0,
          antigravity: { calls: read.calls, models: read.models },
        })
      } else {
        read = { records: cached.records, ...cached.antigravity }
      }
      scan.scannedFiles += 1
      databaseScans.set(dbPath, read)
    } catch (error) {
      if (isMissing(error)) return
      scan.scannedFiles += 1
      scan.skippedFiles += 1
      log.warn('[agent-usage] Skipped an Antigravity database it could not read', { error: String(error) })
    }
  })
  context.cache.retain('antigravity', recent)
  const ordered = [...databaseScans].sort(([left], [right]) => left.localeCompare(right)).map(([, read]) => read)
  appendRecords(scan.records, resolveAntigravityRecords(ordered, sinceMs))
  return scan
}
