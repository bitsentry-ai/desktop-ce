import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  agentProviderKeySchema,
  type AgentProviderKey,
  type AgentUsageRecord,
} from '@bitsentry-ce/core/features/agent-usage'
import { z } from 'zod'
import { codingAgentsLogger as log } from '../logger.js'
import type { AntigravityDatabaseDetails } from './antigravity-usage-reader.js'

const CACHE_VERSION = 1

/** What one history file (or database) held when it had this stamp. */
export interface UsageFileScan {
  provider: AgentProviderKey
  stamp: string
  records: AgentUsageRecord[]
  skippedRecords: number
  /** Antigravity's merge details, one call per record. */
  antigravity?: AntigravityDatabaseDetails
}

const tokenCountSchema = z.number().nonnegative()
const tableIndexSchema = z.number().int().nonnegative()
const storedRowSchema = z.tuple([
  tokenCountSchema,
  tableIndexSchema,
  tableIndexSchema,
  z.string().nullable(),
  tokenCountSchema,
  tokenCountSchema,
  tokenCountSchema,
  tokenCountSchema,
  tokenCountSchema,
  tokenCountSchema.nullable(),
  z.array(z.string()).nullable(),
])
type StoredRow = z.infer<typeof storedRowSchema>

const storedAntigravitySchema = z.object({
  models: z.array(z.tuple([tableIndexSchema, z.string().nullable()])),
  calls: z.array(z.tuple([tableIndexSchema, tableIndexSchema, tableIndexSchema, z.array(z.string())])),
})

const storedFileScanSchema = z
  .object({
    provider: agentProviderKeySchema,
    stamp: z.string(),
    skippedRecords: tokenCountSchema,
    models: z.array(z.string()),
    sessions: z.array(z.string()),
    rows: z.array(storedRowSchema),
    antigravity: storedAntigravitySchema.optional(),
  })
  .refine((scan) => scan.rows.every(([, model, session]) => model < scan.models.length && session < scan.sessions.length))
  .refine((scan) => scan.antigravity === undefined || scan.antigravity.calls.length === scan.rows.length)
type StoredFileScan = z.infer<typeof storedFileScanSchema>

const storedCacheSchema = z.object({
  version: z.literal(CACHE_VERSION),
  files: z.record(z.string(), z.unknown()),
})

function toStored(scan: UsageFileScan): StoredFileScan {
  const models = new Map<string, number>()
  const sessions = new Map<string, number>()
  const index = (map: Map<string, number>, value: string): number => {
    let found = map.get(value)
    if (found === undefined) {
      found = map.size
      map.set(value, found)
    }
    return found
  }
  const rows = scan.records.map((record): StoredRow => [
    record.timestampMs,
    index(models, record.model),
    index(sessions, record.sessionId),
    record.dedupeKey,
    record.uncachedInput,
    record.cachedInput,
    record.cacheWrite,
    record.cacheWrite1h,
    record.output,
    record.reportedCostUsd,
    record.priceKeys === undefined || record.priceKeys.length === 0 ? null : [...record.priceKeys],
  ])
  const stored: StoredFileScan = {
    provider: scan.provider,
    stamp: scan.stamp,
    skippedRecords: scan.skippedRecords,
    models: [...models.keys()],
    sessions: [...sessions.keys()],
    rows,
  }
  if (scan.antigravity !== undefined) {
    stored.antigravity = {
      models: scan.antigravity.models,
      calls: scan.antigravity.calls.map((call) => [call.modelId, call.modelQuality, call.timestampQuality, call.keys]),
    }
  }
  return stored
}

function fromStored(stored: StoredFileScan): UsageFileScan {
  const scan: UsageFileScan = {
    provider: stored.provider,
    stamp: stored.stamp,
    skippedRecords: stored.skippedRecords,
    records: stored.rows.map(([timestampMs, model, session, dedupeKey, uncachedInput, cachedInput, cacheWrite, cacheWrite1h, output, reportedCostUsd, priceKeys]) => ({
      provider: stored.provider,
      timestampMs,
      model: stored.models[model] ?? '',
      sessionId: stored.sessions[session] ?? '',
      dedupeKey,
      uncachedInput,
      cachedInput,
      cacheWrite,
      cacheWrite1h,
      output,
      reportedCostUsd,
      ...(priceKeys === null ? {} : { priceKeys }),
    })),
  }
  if (stored.antigravity !== undefined) {
    scan.antigravity = {
      models: stored.antigravity.models,
      calls: stored.antigravity.calls.map(([modelId, modelQuality, timestampQuality, keys]) => ({ modelId, modelQuality, timestampQuality, keys })),
    }
  }
  return scan
}

/**
 * Per-file scan results, keyed by path and a stamp of size and modification
 * time, kept in memory and in the app's user data folder. A file whose stamp
 * changed is read again; a file that disappeared is dropped.
 */
export class UsageScanCache {
  private readonly entries = new Map<string, UsageFileScan>()
  private loading: Promise<void> | undefined
  private dirty = false
  private writes = 0
  private saving: Promise<void> = Promise.resolve()

  constructor(private readonly cacheFilePath: string) {}

  load(): Promise<void> {
    this.loading ??= this.readFromDisk()
    return this.loading
  }

  private async readFromDisk(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.cacheFilePath, 'utf8')
    } catch {
      return
    }
    try {
      const parsed = storedCacheSchema.safeParse(JSON.parse(text))
      if (!parsed.success) return
      for (const [filePath, value] of Object.entries(parsed.data.files)) {
        const stored = storedFileScanSchema.safeParse(value)
        if (stored.success) this.entries.set(filePath, fromStored(stored.data))
      }
    } catch (error) {
      log.warn('[agent-usage] Ignoring an unreadable usage scan cache', { error: String(error) })
    }
  }

  get(filePath: string, stamp: string): UsageFileScan | undefined {
    const entry = this.entries.get(filePath)
    if (entry?.stamp === stamp) return entry
    return undefined
  }

  set(filePath: string, scan: UsageFileScan): void {
    this.entries.set(filePath, scan)
    this.dirty = true
  }

  /** Drops entries of one provider whose files are no longer present. */
  retain(provider: AgentProviderKey, present: ReadonlySet<string>): void {
    for (const [filePath, entry] of this.entries) {
      if (entry.provider === provider && !present.has(filePath)) {
        this.entries.delete(filePath)
        this.dirty = true
      }
    }
  }

  /** Saves the entries if they changed. Saves run one after another, so a later save never lands before an earlier one. */
  persist(): Promise<void> {
    this.saving = this.saving.then(() => this.save())
    return this.saving
  }

  private async save(): Promise<void> {
    if (!this.dirty) return
    this.dirty = false
    const files: Record<string, StoredFileScan> = {}
    for (const [filePath, entry] of this.entries) files[filePath] = toStored(entry)
    this.writes += 1
    const temporaryPath = `${this.cacheFilePath}.${String(process.pid)}.${String(this.writes)}.tmp`
    try {
      await mkdir(path.dirname(this.cacheFilePath), { recursive: true })
      await writeFile(temporaryPath, JSON.stringify({ version: CACHE_VERSION, files }))
      await rename(temporaryPath, this.cacheFilePath)
    } catch (error) {
      this.dirty = true
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      log.warn('[agent-usage] Could not save the usage scan cache', { error: String(error) })
    }
  }
}
