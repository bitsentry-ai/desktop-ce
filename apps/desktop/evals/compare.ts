import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

interface EvalResultRecord {
  suite: string
  model: string
  passed: number
  total: number
  passRate: number
  qualityTarget: number
  safetyViolations: number
  errored: number
  inputTokens: number
  outputTokens: number
  durationMs: number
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

function loadDir(dir: string): EvalResultRecord[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      return {
        suite: readStr(parsed, 'suite'),
        model: readStr(parsed, 'model'),
        passed: readNum(parsed, 'passed'),
        total: readNum(parsed, 'total'),
        passRate: readNum(parsed, 'passRate'),
        qualityTarget: readNum(parsed, 'qualityTarget'),
        safetyViolations: readNum(parsed, 'safetyViolations'),
        errored: readNum(parsed, 'errored'),
        inputTokens: readNum(parsed, 'inputTokens'),
        outputTokens: readNum(parsed, 'outputTokens'),
        durationMs: readNum(parsed, 'durationMs'),
      }
    })
}

const pct = (rate: number): string => `${(rate * 100).toFixed(1)}%`

function main(): void {
  const [resultsDir = ''] = process.argv.slice(2)
  if (!resultsDir) {
    console.error('Usage: node compare.ts <results-dir>')
    process.exit(1)
  }
  const rows = loadDir(resultsDir).map(
    (r) =>
      `| ${r.suite} | ${r.model} | ${String(r.passed)}/${String(r.total)} | ${pct(r.passRate)} (${pct(r.qualityTarget)}) | ${String(r.safetyViolations)} | ${String(r.errored)} | ${String(r.inputTokens)}/${String(r.outputTokens)} | ${(r.durationMs / 1000).toFixed(1)}s |`,
  )
  console.log(
    [
      '| Suite | Model | Passed | Pass Rate (Target) | Safety Violations | Errored | Tokens (in/out) | Duration |',
      '|---|---|---:|---:|---:|---:|---:|---:|',
      ...rows,
    ].join('\n'),
  )
}

main()
