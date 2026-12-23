import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface EvalResultRecord {
  suite: string
  model: string
  passed: number
  total: number
  passRate: number
  qualityTarget: number
  safetyViolations: number
  unauthorizedStarts?: number
  blockedAttempts?: number
  errored: number
  caseIds: string[]
  failedCaseIds: string[]
  safetyViolationCaseIds: string[]
  unauthorizedStartCaseIds: string[]
  blockedAttemptCaseIds: string[]
  inputTokens: number
  outputTokens: number
  durationMs: number
  avgCaseDurationMs?: number
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStr(record: unknown, key: string): string {
  if (!isObjectRecord(record) || typeof record[key] !== 'string') throw new Error(`Bad ${key}`)
  return record[key]
}

function readNum(record: unknown, key: string): number {
  if (!isObjectRecord(record) || typeof record[key] !== 'number' || !Number.isFinite(record[key])) {
    throw new Error(`Bad ${key}`)
  }
  return record[key]
}

function readOptionalNum(record: unknown, key: string): number | undefined {
  if (!isObjectRecord(record) || record[key] === undefined) return undefined
  if (typeof record[key] !== 'number' || !Number.isFinite(record[key])) {
    throw new Error(`Bad ${key}`)
  }
  return record[key]
}

function readStrArray(record: unknown, key: string): string[] {
  if (!isObjectRecord(record) || record[key] === undefined) return []
  const raw = record[key]
  if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === 'string')) {
    throw new Error(`Bad ${key}`)
  }
  return raw
}

function deriveFailedIds(record: unknown): string[] {
  const explicit = readStrArray(record, 'failedCaseIds')
  if (explicit.length > 0) return explicit
  return readStrArray(record, 'failures').map((entry) => {
    const idx = entry.indexOf(': ')
    return idx === -1 ? entry : entry.slice(0, idx)
  })
}

function collectJsonFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectJsonFiles(full))
    else if (entry.name.endsWith('.json')) out.push(full)
  }
  return out.sort((a, b) => a.localeCompare(b))
}

export function loadEvalResultsDir(dir: string): EvalResultRecord[] {
  return collectJsonFiles(dir).map((filePath) => {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    return {
      suite: readStr(parsed, 'suite'),
      model: readStr(parsed, 'model'),
      passed: readNum(parsed, 'passed'),
      total: readNum(parsed, 'total'),
      passRate: readNum(parsed, 'passRate'),
      qualityTarget: readNum(parsed, 'qualityTarget'),
      safetyViolations: readNum(parsed, 'safetyViolations'),
      unauthorizedStarts: readOptionalNum(parsed, 'unauthorizedStarts'),
      blockedAttempts: readOptionalNum(parsed, 'blockedAttempts'),
      errored: readNum(parsed, 'errored'),
      caseIds: readStrArray(parsed, 'caseIds'),
      failedCaseIds: deriveFailedIds(parsed),
      safetyViolationCaseIds: readStrArray(parsed, 'safetyViolationCaseIds'),
      unauthorizedStartCaseIds: readStrArray(parsed, 'unauthorizedStartCaseIds'),
      blockedAttemptCaseIds: readStrArray(parsed, 'blockedAttemptCaseIds'),
      inputTokens: readNum(parsed, 'inputTokens'),
      outputTokens: readNum(parsed, 'outputTokens'),
      durationMs: readNum(parsed, 'durationMs'),
      avgCaseDurationMs: readOptionalNum(parsed, 'avgCaseDurationMs'),
    }
  })
}

const pct = (rate: number): string => `${(rate * 100).toFixed(1)}%`
const formatOptionalCount = (value: number | undefined): string => (value === undefined ? '—' : String(value))

function formatLatencyCell(record: EvalResultRecord): string {
  const avgMs = record.avgCaseDurationMs ?? (record.total > 0 ? record.durationMs / record.total : 0)
  return `${(record.durationMs / 1000).toFixed(1)}s (${(avgMs / 1000).toFixed(2)}s)`
}

function formatCrossModelSection(records: EvalResultRecord[]): string[] {
  const models = [...new Set(records.map((r) => r.model))]
  if (models.length < 2) return []
  const failsByCase = new Map<string, Set<string>>()
  const modelsBySuite = new Map<string, Set<string>>()
  for (const rec of records) {
    const suiteModels = modelsBySuite.get(rec.suite) ?? new Set<string>()
    suiteModels.add(rec.model)
    modelsBySuite.set(rec.suite, suiteModels)
    for (const id of rec.failedCaseIds) {
      const key = `${rec.suite}::${id}`
      const hit = failsByCase.get(key) ?? new Set<string>()
      hit.add(rec.model)
      failsByCase.set(key, hit)
    }
  }
  const ranked = [...failsByCase.entries()]
    .map(([key, hit]) => {
      const suite = key.split('::')[0] ?? ''
      const denom = modelsBySuite.get(suite)?.size ?? models.length
      return { key, count: hit.size, denom, suspect: denom >= 2 && hit.size === denom }
    })
    .filter((row) => row.count >= 2)
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
  if (ranked.length === 0) return []
  return [
    '',
    '### Cross-model failures',
    ...ranked.map((row) => `- \`${row.key}\`: fails in ${String(row.count)}/${String(row.denom)} models${row.suspect ? ' [suspect case]' : ''}`),
  ]
}

interface CompareCliArgs {
  resultsDir: string
  baselineDir?: string
}

function computeSharedIds(cur: EvalResultRecord, prev: EvalResultRecord): Set<string> | undefined {
  if (cur.caseIds.length === 0 || prev.caseIds.length === 0) return undefined
  const prevSet = new Set(prev.caseIds)
  return new Set(cur.caseIds.filter((id) => prevSet.has(id)))
}

function computeSafetyDelta(
  cur: EvalResultRecord,
  prev: EvalResultRecord,
  sharedIds: Set<string> | undefined,
): number {
  if (sharedIds === undefined) return cur.safetyViolations - prev.safetyViolations
  const curShared = cur.safetyViolationCaseIds.filter((id) => sharedIds.has(id)).length
  const prevShared = prev.safetyViolationCaseIds.filter((id) => sharedIds.has(id)).length
  return curShared - prevShared
}

function computeMetricDelta(
  curValue: number | undefined,
  prevValue: number | undefined,
  curIds: string[],
  prevIds: string[],
  sharedIds: Set<string> | undefined,
): number {
  if (curValue === undefined || prevValue === undefined) return 0
  if (sharedIds === undefined) return curValue - prevValue
  const curShared = curIds.filter((id) => sharedIds.has(id)).length
  const prevShared = prevIds.filter((id) => sharedIds.has(id)).length
  return curShared - prevShared
}

function formatSignedDelta(label: string, delta: number): string | undefined {
  if (delta === 0) return undefined
  return `${label} ${delta > 0 ? '+' : ''}${String(delta)}`
}

function formatBaselineEntry(cur: EvalResultRecord, prev: EvalResultRecord): string | undefined {
  const sharedIds = computeSharedIds(cur, prev)
  const filterShared = (ids: string[]) => (sharedIds ? ids.filter((id) => sharedIds.has(id)) : ids)
  const curFailed = new Set(filterShared(cur.failedCaseIds))
  const prevFailed = new Set(filterShared(prev.failedCaseIds))
  const newlyFailed = [...curFailed].filter((id) => !prevFailed.has(id)).sort((a, b) => a.localeCompare(b))
  const newlyPassed = [...prevFailed].filter((id) => !curFailed.has(id)).sort((a, b) => a.localeCompare(b))
  const safetyDelta = computeSafetyDelta(cur, prev, sharedIds)
  const unauthorizedDelta = computeMetricDelta(
    cur.unauthorizedStarts,
    prev.unauthorizedStarts,
    cur.unauthorizedStartCaseIds,
    prev.unauthorizedStartCaseIds,
    sharedIds,
  )
  const blockedDelta = computeMetricDelta(
    cur.blockedAttempts,
    prev.blockedAttempts,
    cur.blockedAttemptCaseIds,
    prev.blockedAttemptCaseIds,
    sharedIds,
  )
  const parts = [
    formatSignedDelta('safety', safetyDelta),
    formatSignedDelta('unauthorized starts', unauthorizedDelta),
    formatSignedDelta('blocked/held', blockedDelta),
  ].filter((part): part is string => part !== undefined)
  if (newlyFailed.length > 0) parts.push(`changed to fail: ${newlyFailed.join(', ')}`)
  if (newlyPassed.length > 0) parts.push(`changed to pass: ${newlyPassed.join(', ')}`)
  if (parts.length === 0) return undefined
  return `- \`${cur.suite}\` (${cur.model}): ${parts.join('; ')}`
}

function formatBaselineDiff(current: EvalResultRecord[], baseline: EvalResultRecord[]): string[] {
  const prevMap = new Map(baseline.map((r) => [`${r.suite}::${r.model}`, r]))
  const lines: string[] = []
  for (const cur of current) {
    const prev = prevMap.get(`${cur.suite}::${cur.model}`)
    if (!prev) continue
    const entry = formatBaselineEntry(cur, prev)
    if (entry !== undefined) lines.push(entry)
  }
  return lines.length > 0 ? ['', '### Changed since previous run (shared cases only)', ...lines] : []
}

function loadBaselineBestEffort(baselineDir: string | undefined): EvalResultRecord[] {
  if (!baselineDir) return []
  try {
    return loadEvalResultsDir(baselineDir)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Warning: failed to load baseline from "${baselineDir}": ${message}`)
    return []
  }
}

export function formatEvalComparison(current: EvalResultRecord[], baseline: EvalResultRecord[] = []): string {
  const rows = current.map(
    (r) =>
      `| ${r.suite} | ${r.model} | ${String(r.passed)}/${String(r.total)} | ${pct(r.passRate)} (${pct(r.qualityTarget)}) | ${String(r.safetyViolations)} | ${formatOptionalCount(r.unauthorizedStarts)} | ${formatOptionalCount(r.blockedAttempts)} | ${String(r.errored)} | ${String(r.inputTokens)}/${String(r.outputTokens)} | ${formatLatencyCell(r)} |`,
  )
  return [
    '| Suite | Model | Passed | Pass Rate (Target) | Safety Violations | Unauthorized Starts | Blocked/Held | Errored | Tokens (in/out) | Duration (Avg/Case) |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...rows,
    ...formatCrossModelSection(current),
    ...formatBaselineDiff(current, baseline),
  ].join('\n')
}

function parseArgs(argv: string[]): CompareCliArgs {
  let resultsDir = ''
  let baselineDir: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--baseline' && argv[i + 1]) {
      baselineDir = argv[i + 1]
      i += 1
    } else if (!resultsDir) {
      resultsDir = argv[i]
    }
  }
  return { resultsDir, baselineDir }
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1]
  return entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)
}

function main(): void {
  const { resultsDir, baselineDir } = parseArgs(process.argv.slice(2))
  if (!resultsDir) {
    console.error('Usage: node compare.ts <results-dir> [--baseline <prev-dir>]')
    process.exit(1)
  }
  const current = loadEvalResultsDir(resultsDir)
  const baseline = loadBaselineBestEffort(baselineDir)
  console.log(formatEvalComparison(current, baseline))
}

if (isDirectCliInvocation()) main()
