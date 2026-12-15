import path from 'node:path'
import { z } from 'zod'
import type { AgentUsageRecord } from '@bitsentry-ce/core/features/agent-usage'
import type { OpenCodeSqliteQuery } from './opencode-usage-reader.js'
import {
  decodeProtobufFields,
  protobufBytes,
  protobufMessage,
  protobufNumber,
  protobufRepeatedBytes,
  protobufText,
  protobufTimestampMs,
  type ProtobufFields,
} from './protobuf-fields.js'

interface AntigravityCallDetails {
  modelId: number
  modelQuality: number
  timestampQuality: number
  keys: string[]
}

/** What merging Antigravity calls across databases needs besides the records. */
export interface AntigravityDatabaseDetails {
  calls: AntigravityCallDetails[]
  models: [number, string | null][]
}

/** The calls of one Antigravity conversation database, before copies in other databases are merged. */
export interface AntigravityDatabaseScan extends AntigravityDatabaseDetails {
  records: AgentUsageRecord[]
}

const DATA_FOLDERS = ['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup'] as const
const GENERATION_PAGE_ROWS = 32
const STEP_PAGE_ROWS = 512
const QUERY_TIMEOUT_MS = 60_000
const FIRST_ROW_ID = Number.MIN_SAFE_INTEGER

const ROOT_FIELDS = new Set([1])
const GENERATION_FIELDS = new Set([3, 4, 9, 17, 19, 21])
const STEP_FIELDS = new Set([1, 8, 9, 24, 28])
const STEP_MODEL_FIELDS = new Set([1, 8, 12])
const USAGE_FIELDS = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12])
const RETRY_FIELDS = new Set([2])
const TIME_WRAPPER_FIELDS = new Set([4])
const TIMESTAMP_FIELDS = new Set([1, 2])
const TRAJECTORY_FIELDS = new Set([2])
const CALL_KEY_FIELDS = [11, 12, 7] as const

const CONCRETE_MODEL_QUALITY = 4
const LEARNED_MODEL_QUALITY = 3
const KNOWN_ID_MODEL_QUALITY = 2
const NAMED_MODEL_QUALITY = 1

/** The model Antigravity means by each model id it records, for calls that carry no model name. */
export const ANTIGRAVITY_MODEL_IDS: ReadonlyMap<number, string> = new Map<number, string>([
  [246, 'gemini-2.5-pro'],
  [312, 'gemini-2.5-flash'],
  [313, 'gemini-2.5-flash-thinking'],
  [329, 'gemini-2.5-flash-thinking'],
  [330, 'gemini-2.5-flash-lite'],
  [281, 'claude-sonnet-4'],
  [282, 'claude-sonnet-4'],
  [290, 'claude-opus-4'],
  [291, 'claude-opus-4'],
  [333, 'claude-sonnet-4-5'],
  [334, 'claude-sonnet-4-5'],
  [340, 'claude-haiku-4-5'],
  [341, 'claude-haiku-4-5'],
  [342, 'gpt-oss-120b-medium'],
  [1016, 'gemini-3.1-pro'],
  [1018, 'gemini-3-flash-preview'],
  [1020, 'gemini-3.5-flash-medium'],
  [1021, 'gemini-3.1-flash-image'],
  [1026, 'claude-opus-4-6'],
  [1035, 'claude-sonnet-4-6'],
  [1036, 'gemini-3.1-pro'],
  [1037, 'gemini-3.1-pro'],
  [1047, 'gemini-3-flash-preview'],
  [1050, 'gemini-3.1-flash-lite'],
  [1071, 'gemini-3.6-flash-high'],
  [1072, 'gemini-3.6-flash-medium'],
  [1073, 'gemini-3.6-flash-low'],
  [1084, 'gemini-3-flash-preview'],
  [1132, 'gemini-3.5-flash-high'],
  [1133, 'gemini-3.5-flash-high'],
  [1187, 'gemini-3.5-flash-extra-low'],
  [1196, 'gemini-3.6-flash'],
  [1266, 'gemini-3.6-flash'],
  [1298, 'gemini-3.7-flash-high'],
  [1299, 'gemini-3.7-flash-medium'],
  [1300, 'gemini-3.7-flash-low'],
  [1301, 'gemini-3.7-flash-tiered'],
  [1318, 'gemini-3.8-flash-high'],
  [1319, 'gemini-3.8-flash-medium'],
  [1320, 'gemini-3.8-flash-low'],
  [1322, 'gemini-3.8-flash-tiered'],
  [1402, 'claude-opus-5-5'],
  [1417, 'gemini-4-argon'],
  [1418, 'gemini-4-argon'],
  [1419, 'gemini-4-argon'],
  [1427, 'gemini-4-carbon'],
  [1437, 'gemini-4-carbon'],
  [1525, 'gemini-4-hydrogen'],
  [1526, 'gemini-4-hydrogen'],
  [1527, 'gemini-4-hydrogen'],
  [1532, 'gemini-4-neon'],
  [1533, 'gemini-4-neon'],
  [1537, 'gemini-pro-orchestrator-neon'],
  [1667, 'gemini-pro-orchestrator'],
  [1669, 'gemini-4-hydrogen-orchestrator'],
  [1681, 'gemini-pro-orchestrator-argon'],
])

const PRICE_MODEL_ALIASES = new Map([
  ['gemini-3.7-flash-safety-le', 'gemini-3.7-flash'],
  ['gemini-pro-orchestrator-neon', 'gemini-4-neon'],
  ['gemini-pro-orchestrator-argon', 'gemini-4-argon'],
  ['gemini-pro-orchestrator-g1-pro', 'gemini-4-argon'],
  ['gemini-pro-orchestrator', 'gemini-4-carbon'],
])
const PREVIEW_PRICE_MODELS = new Map([
  ['gemini-3-flash', 'gemini-3-flash-preview'],
  ['gemini-3.1-pro', 'gemini-3.1-pro-preview'],
])
const FLASH_ROUTING_MODEL = /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/
const VARIANT_SUFFIX = /-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/
const CONCRETE_MODEL = /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/
const PLACEHOLDER_MODEL = /^model[_-]/

/**
 * Folders Antigravity keeps conversations in: `ANTIGRAVITY_DATA_DIR` (comma
 * separated) when set, otherwise its folders under `~/.gemini` and
 * `~/.config/antigravity`.
 */
export function antigravityDataRoots(env: NodeJS.ProcessEnv, homeDir: string): string[] {
  const configured = (env.ANTIGRAVITY_DATA_DIR ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
  const defaults = [...DATA_FOLDERS.map((name) => path.join(homeDir, '.gemini', name)), path.join(homeDir, '.config', 'antigravity')]
  const roots = configured.length > 0 ? configured : defaults
  return [...new Set(roots.map((root) => path.resolve(root === '~' || root.startsWith('~/') ? path.join(homeDir, root.slice(1)) : root)))]
}

/**
 * The model whose list price an Antigravity model is billed at. Effort and
 * routing variants share their base model's price; `-h` is dropped only from
 * Gemini models.
 */
export function antigravityPriceModel(model: string): string {
  if (FLASH_ROUTING_MODEL.test(model)) return 'gemini-3.5-flash'
  const alias = PRICE_MODEL_ALIASES.get(model)
  if (alias !== undefined) return alias
  const base = model.startsWith('gemini-') && model.endsWith('-h') ? model.slice(0, -2) : model.replace(VARIANT_SUFFIX, '')
  return PREVIEW_PRICE_MODELS.get(base) ?? base
}

function withVariantSuffix(name: string): string {
  const trimmed = name.trimEnd()
  if (!trimmed.endsWith(')')) return name
  const open = trimmed.indexOf('(', trimmed.lastIndexOf(')', trimmed.length - 2) + 1)
  if (open < 0) return name
  return `${trimmed.slice(0, open).trimEnd()}-${trimmed.slice(open + 1, -1)}`
}

function modelName(name: string): string {
  if (name === '') return ''
  const normalized = withVariantSuffix(name.toLowerCase()).replace(/\s+/g, '-')
  if (!normalized.startsWith('claude-')) return normalized
  return normalized.replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1').replaceAll('.', '-')
}

function isConcreteModel(model: string): boolean {
  return CONCRETE_MODEL.test(model) && !FLASH_ROUTING_MODEL.test(model)
}

function rememberModel(models: Map<number, string | null>, id: number, model: string | null): void {
  const previous = models.get(id)
  if (previous === undefined) {
    models.set(id, model)
    return
  }
  if (previous === model) return
  if (previous === null || model === null || antigravityPriceModel(previous) !== antigravityPriceModel(model)) {
    models.set(id, null)
  }
}

interface CallMetadata {
  model: string
  modelId: number
  timestampMs: number | null
  usages: ProtobufFields[]
}

interface MetadataLayout {
  usage: number
  retries: number
  names: readonly [number, number]
  modelId: number
}

const STEP_LAYOUT: MetadataLayout = { usage: 9, retries: 28, names: [12, 8], modelId: 1 }
const GENERATION_LAYOUT: MetadataLayout = { usage: 4, retries: 17, names: [19, 21], modelId: 3 }

function isNamedModel(name: string): boolean {
  return name !== '' && !PLACEHOLDER_MODEL.test(name)
}

function callMetadata(data: ProtobufFields, modelFields: ProtobufFields, layout: MetadataLayout, timestampMs: number | null): CallMetadata {
  const usage = protobufBytes(data, layout.usage)
  const primary = usage === undefined ? undefined : decodeProtobufFields(usage.slice(), USAGE_FIELDS)
  const usages = primary === undefined ? [] : [primary]
  for (const retry of protobufRepeatedBytes(data, layout.retries)) {
    const retryUsage = protobufBytes(decodeProtobufFields(retry, RETRY_FIELDS), 2)
    if (retryUsage !== undefined) usages.push(decodeProtobufFields(retryUsage.slice(), USAGE_FIELDS))
  }
  const names = layout.names.map((field) => modelName(protobufText(modelFields, field)))
  const usageModelId = primary === undefined ? 0 : protobufNumber(primary, 1)
  return {
    model: names.find(isConcreteModel) ?? names.find(isNamedModel) ?? '',
    modelId: protobufNumber(modelFields, layout.modelId) || usageModelId,
    timestampMs,
    usages,
  }
}

function decodeStepMetadata(bytes: Uint8Array): CallMetadata {
  const data = decodeProtobufFields(bytes, STEP_FIELDS)
  const timestampMs =
    protobufTimestampMs(protobufMessage(data, 8, TIMESTAMP_FIELDS)) ?? protobufTimestampMs(protobufMessage(data, 1, TIMESTAMP_FIELDS))
  return callMetadata(data, protobufMessage(data, 24, STEP_MODEL_FIELDS), STEP_LAYOUT, timestampMs)
}

function decodeGenerationMetadata(bytes: Uint8Array): CallMetadata {
  const root = decodeProtobufFields(bytes, ROOT_FIELDS)
  if (protobufBytes(root, 1) === undefined) throw new Error('An Antigravity generation has no metadata.')
  const data = protobufMessage(root, 1, GENERATION_FIELDS)
  const generationTime = protobufMessage(protobufMessage(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS)
  return callMetadata(data, data, GENERATION_LAYOUT, protobufTimestampMs(generationTime))
}

interface IndexedMetadata {
  idx: number
  metadata: CallMetadata
}

interface CallSources {
  sessionId: string
  generations: IndexedMetadata[]
  steps: IndexedMetadata[]
  trajectoryTimestampMs: number | null
  fallbackTimestampMs: number
}

function pickModel(entry: CallMetadata, generation: CallMetadata | undefined, modelId: number): string {
  const matches = (metadata: CallMetadata): boolean => modelId === 0 || metadata.modelId === modelId
  if (matches(entry) && entry.model !== '') return entry.model
  if (generation !== undefined && matches(generation)) return generation.model
  return ''
}

interface CallSlot {
  position: string
  metadata: CallMetadata
  generation: CallMetadata | undefined
  usage: ProtobufFields
}

function timestampQuality(metadata: CallMetadata, sources: CallSources): number {
  if (metadata.timestampMs !== null) return 2
  return sources.trajectoryTimestampMs === null ? 0 : 1
}

function modelQuality(model: string): number {
  if (isConcreteModel(model)) return CONCRETE_MODEL_QUALITY
  return model === '' ? 0 : NAMED_MODEL_QUALITY
}

function collectCall(sources: CallSources, scan: AntigravityDatabaseScan, slot: CallSlot): void {
  const { metadata, usage } = slot
  const modelId = protobufNumber(usage, 1) || metadata.modelId
  const model = pickModel(metadata, slot.generation, modelId)
  const output = Math.max(protobufNumber(usage, 3), protobufNumber(usage, 9) + protobufNumber(usage, 10))
  const uncachedInput = protobufNumber(usage, 2)
  const cachedInput = protobufNumber(usage, 5)
  const cacheWrite = protobufNumber(usage, 4)
  if (uncachedInput + cachedInput + cacheWrite + output === 0) return
  const keys = CALL_KEY_FIELDS.flatMap((field) => {
    const id = protobufText(usage, field)
    return id === '' ? [] : [`antigravity:${String(field)}:${id}`]
  })
  scan.records.push({
    provider: 'antigravity',
    timestampMs: metadata.timestampMs ?? sources.trajectoryTimestampMs ?? sources.fallbackTimestampMs,
    model,
    sessionId: sources.sessionId,
    dedupeKey: keys[0] ?? `antigravity:${sources.sessionId}:${slot.position}`,
    reportedCostUsd: null,
    uncachedInput,
    cachedInput,
    cacheWrite,
    cacheWrite1h: 0,
    output,
  })
  scan.calls.push({ modelId, modelQuality: modelQuality(model), timestampQuality: timestampQuality(metadata, sources), keys })
}

function collectCalls(sources: CallSources, scan: AntigravityDatabaseScan): void {
  const generationsByIdx = new Map(sources.generations.map(({ idx, metadata }) => [idx, metadata]))
  const groups = [
    ['step', sources.steps],
    ['generation', sources.generations],
  ] as const
  for (const [source, entries] of groups) {
    for (const [index, { idx, metadata }] of entries.entries()) {
      const generation = source === 'step' ? generationsByIdx.get(idx) : undefined
      for (const [usageIndex, usage] of metadata.usages.entries()) {
        collectCall(sources, scan, { position: `${source}:${String(index)}:${String(usageIndex)}`, metadata, generation, usage })
      }
    }
  }
}

const tableRowSchema = z.object({ name: z.string() })
const metadataRowSchema = z.object({ row_id: z.number(), idx: z.unknown(), data: z.unknown() })
const trajectoryRowSchema = z.object({ data: z.unknown() })

function metadataEntry(row: z.infer<typeof metadataRowSchema>, table: 'gen_metadata' | 'steps'): IndexedMetadata | undefined {
  const step = table === 'steps'
  if (step && row.data === null) return undefined
  if (typeof row.idx !== 'number' || !(row.data instanceof Uint8Array)) {
    throw new Error(`Antigravity's ${table} table has a row in a shape this app does not know.`)
  }
  return { idx: row.idx, metadata: step ? decodeStepMetadata(row.data) : decodeGenerationMetadata(row.data) }
}

async function readMetadataTable(
  dbPath: string,
  query: OpenCodeSqliteQuery,
  table: 'gen_metadata' | 'steps',
): Promise<IndexedMetadata[]> {
  const step = table === 'steps'
  const column = step ? 'metadata' : 'data'
  const pageRows = step ? STEP_PAGE_ROWS : GENERATION_PAGE_ROWS
  const sql = `SELECT rowid AS row_id, idx, ${column} AS data FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`
  const entries: IndexedMetadata[] = []
  let after = FIRST_ROW_ID
  for (;;) {
    const page = await query({ dbPath, sql, parameters: [after, pageRows], row: metadataRowSchema, timeoutMs: QUERY_TIMEOUT_MS })
    if (page.invalidRows > 0) throw new Error(`Antigravity's ${table} table has rows in a shape this app does not know.`)
    for (const row of page.rows) {
      after = row.row_id
      const entry = metadataEntry(row, table)
      if (entry !== undefined) entries.push(entry)
    }
    if (page.rows.length < pageRows) break
  }
  return entries.sort((left, right) => left.idx - right.idx)
}

async function readTrajectoryTimestamp(dbPath: string, query: OpenCodeSqliteQuery): Promise<number | null> {
  const result = await query({ dbPath, sql: 'SELECT data FROM trajectory_metadata_blob', row: trajectoryRowSchema })
  for (const row of result.rows) {
    if (!(row.data instanceof Uint8Array)) throw new Error("Antigravity's trajectory metadata is in a shape this app does not know.")
    const timestamp = protobufTimestampMs(protobufMessage(decodeProtobufFields(row.data, TRAJECTORY_FIELDS), 2, TIMESTAMP_FIELDS))
    if (timestamp !== null) return timestamp
  }
  return null
}

/**
 * Reads the calls of one Antigravity conversation database: generations and
 * steps, each with its retries, from their protobuf metadata. The session is
 * the file name. A call with no time of its own takes the conversation's,
 * then `fallbackTimestampMs`. Every call is kept, whatever its time, so a
 * copy with its own time can still correct one that fell back. A database
 * that is not a conversation store gives no calls. Throws on metadata this
 * reader cannot decode.
 */
export async function readAntigravityDatabase(
  dbPath: string,
  query: OpenCodeSqliteQuery,
  options: { sessionId: string; fallbackTimestampMs: number },
): Promise<AntigravityDatabaseScan> {
  const scan: AntigravityDatabaseScan = { records: [], calls: [], models: [] }
  const tables = new Set(
    (await query({ dbPath, sql: "SELECT name FROM sqlite_master WHERE type = 'table'", row: tableRowSchema })).rows.map((row) => row.name),
  )
  if (!tables.has('gen_metadata') && !tables.has('steps')) return scan
  const generations = tables.has('gen_metadata') ? await readMetadataTable(dbPath, query, 'gen_metadata') : []
  const steps = tables.has('steps') ? await readMetadataTable(dbPath, query, 'steps') : []
  const trajectoryTimestampMs = tables.has('trajectory_metadata_blob') ? await readTrajectoryTimestamp(dbPath, query) : null
  const models = new Map<number, string | null>()
  for (const { metadata } of [...generations, ...steps]) {
    if (metadata.modelId > 0 && isConcreteModel(metadata.model)) rememberModel(models, metadata.modelId, metadata.model)
  }
  scan.models = [...models]
  collectCalls({ sessionId: options.sessionId, generations, steps, trajectoryTimestampMs, fallbackTimestampMs: options.fallbackTimestampMs }, scan)
  return scan
}

interface CallGroup {
  record: AgentUsageRecord
  modelQuality: number
  timestampQuality: number
  owner: number
  parent: number
  size: number
}

class CallGroups {
  readonly groups: CallGroup[] = []
  private readonly byKey = new Map<string, number>()

  add(record: AgentUsageRecord, details: AntigravityCallDetails): void {
    const index = this.groups.length
    this.groups.push({ record, modelQuality: details.modelQuality, timestampQuality: details.timestampQuality, owner: index, parent: index, size: 1 })
    for (const key of details.keys) {
      const existing = this.byKey.get(key)
      if (existing !== undefined) this.merge(index, existing)
      this.byKey.set(key, index)
    }
  }

  private find(index: number): number {
    let root = index
    while (this.groups[root].parent !== root) root = this.groups[root].parent
    let current = index
    while (current !== root) {
      const next = this.groups[current].parent
      this.groups[current].parent = root
      current = next
    }
    return root
  }

  private merge(left: number, right: number): void {
    let targetIndex = this.find(left)
    let sourceIndex = this.find(right)
    if (targetIndex === sourceIndex) return
    if (this.groups[targetIndex].size < this.groups[sourceIndex].size) [targetIndex, sourceIndex] = [sourceIndex, targetIndex]
    const target = this.groups[targetIndex]
    const source = this.groups[sourceIndex]
    const first = target.owner < source.owner ? target : source
    let bestModel = first
    if (source.modelQuality > target.modelQuality) bestModel = source
    else if (source.modelQuality < target.modelQuality) bestModel = target
    const sourceIsEarlierAtSameQuality =
      source.timestampQuality === target.timestampQuality && source.record.timestampMs < target.record.timestampMs
    const bestTime = source.timestampQuality > target.timestampQuality || sourceIsEarlierAtSameQuality ? source : target
    target.record = {
      ...first.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      uncachedInput: Math.max(target.record.uncachedInput, source.record.uncachedInput),
      cachedInput: Math.max(target.record.cachedInput, source.record.cachedInput),
      cacheWrite: Math.max(target.record.cacheWrite, source.record.cacheWrite),
      output: Math.max(target.record.output, source.record.output),
    }
    target.timestampQuality = bestTime.timestampQuality
    target.modelQuality = bestModel.modelQuality
    target.owner = first.owner
    target.size += source.size
    source.parent = targetIndex
  }
}

interface ResolvedModel {
  model: string
  quality: number
}

function resolvedModel(record: AgentUsageRecord, details: AntigravityCallDetails, learned: string | null | undefined): ResolvedModel {
  if (details.modelQuality === CONCRETE_MODEL_QUALITY) return { model: record.model, quality: CONCRETE_MODEL_QUALITY }
  if (typeof learned === 'string') return { model: learned, quality: LEARNED_MODEL_QUALITY }
  const known = learned === null ? undefined : ANTIGRAVITY_MODEL_IDS.get(details.modelId)
  if (known !== undefined) return { model: known, quality: KNOWN_ID_MODEL_QUALITY }
  if (record.model !== '') return { model: record.model, quality: details.modelQuality }
  return { model: details.modelId > 0 ? `antigravity-model-${String(details.modelId)}` : 'antigravity-unknown', quality: details.modelQuality }
}

/**
 * Merges Antigravity calls across databases. A call is named by its own
 * model, else the name another call with the same model id carried, else a
 * known id. Calls that share a response, request or trajectory id are one
 * call: it keeps the most tokens of each kind, the best model name and the
 * most exact time. Each call is priced as its base model. Merged calls
 * before `sinceMs` are left out.
 */
export function resolveAntigravityRecords(scans: readonly AntigravityDatabaseScan[], sinceMs = Number.NEGATIVE_INFINITY): AgentUsageRecord[] {
  const models = new Map<number, string | null>()
  for (const scan of scans) {
    for (const [id, model] of scan.models) rememberModel(models, id, model)
  }
  const calls = new CallGroups()
  for (const scan of scans) {
    for (const [index, record] of scan.records.entries()) {
      const details = scan.calls.at(index)
      if (details === undefined) continue
      const { model, quality } = resolvedModel(record, details, models.get(details.modelId))
      calls.add({ ...record, model }, { ...details, modelQuality: quality })
    }
  }
  const merged = calls.groups
    .filter((group, index) => group.parent === index && group.record.timestampMs >= sinceMs)
    .sort((left, right) => left.owner - right.owner)
  return merged.map(({ record }) => {
    const priceModel = antigravityPriceModel(record.model)
    return priceModel === record.model ? record : { ...record, priceKeys: [priceModel] }
  })
}
