import path from 'node:path'
import type { AgentUsageRecord } from '@bitsentry-ce/core/features/agent-usage'
import type { JsonObject, JsonValue } from '@bitsentry-ce/core/shared/json'
import {
  objectField,
  parseJsonObject,
  parseTimestampMs,
  stringField,
  tokenCount,
  type TranscriptLineParser,
  type TranscriptUsageReader,
} from './transcript-usage-reader.js'

interface CodexTokenUsage {
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
}

function readCodexTokenUsage(value: JsonValue | undefined): CodexTokenUsage | null {
  const usage = objectField(value)
  if (usage === undefined) return null
  const input = tokenCount(usage.input_tokens)
  const output = tokenCount(usage.output_tokens)
  const cached = tokenCount(usage.cached_input_tokens ?? 0)
  const cacheWrite = tokenCount(usage.cache_write_input_tokens ?? 0)
  const reasoning = tokenCount(usage.reasoning_output_tokens ?? 0)
  if (
    input === undefined ||
    output === undefined ||
    cached === undefined ||
    cacheWrite === undefined ||
    reasoning === undefined ||
    cached + cacheWrite > input ||
    reasoning > output
  ) {
    return null
  }
  return { input, cached, cacheWrite, output, reasoning }
}

function signature(usage: CodexTokenUsage): string {
  return [usage.input, usage.cached, usage.cacheWrite, usage.output, usage.reasoning].join(',')
}

function isAtLeast(usage: CodexTokenUsage, floor: CodexTokenUsage): boolean {
  return (
    usage.input >= floor.input &&
    usage.cached >= floor.cached &&
    usage.cacheWrite >= floor.cacheWrite &&
    usage.output >= floor.output &&
    usage.reasoning >= floor.reasoning
  )
}

const FORK_COPY_MAX_GAP_MS = 1_000

interface CodexParserState {
  sawSessionMeta: boolean
  sessionId: string
  model: string
  requestLedgerActive: boolean
  lastCountSignature: string | null
  baseline: CodexTokenUsage | null
  baselineAtMs: number
  forkCopyAnchorMs: number | null
  occurrences: Map<string, number>
}

function codexRecord(
  state: CodexParserState,
  timestampMs: number,
  model: string,
  usage: CodexTokenUsage,
  dedupeKey: string | null,
): AgentUsageRecord {
  return {
    provider: 'codex',
    timestampMs,
    model,
    sessionId: state.sessionId,
    dedupeKey,
    reportedCostUsd: null,
    uncachedInput: usage.input - usage.cached - usage.cacheWrite,
    cachedInput: usage.cached,
    cacheWrite: usage.cacheWrite,
    cacheWrite1h: 0,
    output: usage.output,
  }
}

function isForkedRollout(payload: JsonObject): boolean {
  if (stringField(payload.forked_from_id) !== undefined) return true
  const spawn = objectField(objectField(objectField(payload.source)?.subagent)?.thread_spawn)
  return stringField(spawn?.parent_thread_id) !== undefined
}

function readSessionMeta(state: CodexParserState, entry: JsonObject, payload: JsonObject): AgentUsageRecord[] {
  if (state.sawSessionMeta) return []
  state.sawSessionMeta = true
  state.sessionId = stringField(payload.id) ?? stringField(payload.session_id) ?? ''
  const timestampMs = parseTimestampMs(entry.timestamp) ?? parseTimestampMs(payload.timestamp)
  if (timestampMs !== undefined && isForkedRollout(payload)) state.forkCopyAnchorMs = timestampMs
  return []
}

function readRequestLedger(
  state: CodexParserState,
  entry: JsonObject,
  payload: JsonObject,
): AgentUsageRecord[] | null {
  const responseId = stringField(payload.response_id)
  if (responseId === undefined) return []
  const timestampMs = parseTimestampMs(entry.timestamp)
  const usage = readCodexTokenUsage(payload.usage)
  const model = stringField(payload.model) ?? stringField(state.model)
  if (timestampMs === undefined || usage === null || model === undefined) return null
  if (isForkCopy(state, timestampMs)) return []
  state.requestLedgerActive = true
  return [codexRecord(state, timestampMs, model, usage, `codex:response:${responseId}`)]
}

function countDedupeKey(state: CodexParserState, timestampMs: number, last: CodexTokenUsage): string | null {
  if (state.sessionId === '') return null
  const base = `codex:${state.sessionId}:${timestampMs}:${signature(last)}`
  const occurrence = state.occurrences.get(base) ?? 0
  state.occurrences.set(base, occurrence + 1)
  return `${base}:${occurrence}`
}

function isForkCopy(state: CodexParserState, timestampMs: number): boolean {
  if (state.forkCopyAnchorMs === null) return false
  if (timestampMs - state.forkCopyAnchorMs > FORK_COPY_MAX_GAP_MS) {
    state.forkCopyAnchorMs = null
    state.lastCountSignature = null
    return false
  }
  state.forkCopyAnchorMs = timestampMs
  return true
}

function shouldBillTotal(state: CodexParserState, total: CodexTokenUsage, timestampMs: number): boolean {
  const baseline = state.baseline
  if (baseline === null) return true
  if (signature(total) === signature(baseline)) return false
  if (isAtLeast(total, baseline)) return true
  return timestampMs > state.baselineAtMs
}

function rebase(state: CodexParserState, total: CodexTokenUsage, timestampMs: number): void {
  state.baseline = total
  state.baselineAtMs = Math.max(state.baselineAtMs, timestampMs)
}

function isNewCount(state: CodexParserState, last: CodexTokenUsage, total: CodexTokenUsage | null, timestampMs: number): boolean {
  if (total === null) {
    const lastSignature = signature(last)
    if (lastSignature === state.lastCountSignature) return false
    state.lastCountSignature = lastSignature
    return true
  }
  if (!shouldBillTotal(state, total, timestampMs)) return false
  rebase(state, total, timestampMs)
  return true
}

function readTokenCount(
  state: CodexParserState,
  entry: JsonObject,
  payload: JsonObject,
): AgentUsageRecord[] | null {
  const info = objectField(payload.info)
  if (info === undefined) return []
  const timestampMs = parseTimestampMs(entry.timestamp)
  const total = readCodexTokenUsage(info.total_token_usage)
  if (state.requestLedgerActive) {
    if (total !== null && timestampMs !== undefined) rebase(state, total, timestampMs)
    return []
  }
  const last = readCodexTokenUsage(info.last_token_usage)
  if (last === null || timestampMs === undefined) return null
  if (last.input + last.output === 0) return []

  const hasTotal = info.total_token_usage !== undefined && info.total_token_usage !== null
  if (hasTotal && total === null) return null
  const forkCopy = isForkCopy(state, timestampMs)
  if (!isNewCount(state, last, total, timestampMs) || forkCopy || state.model === '') return []
  return [codexRecord(state, timestampMs, state.model, last, countDedupeKey(state, timestampMs, last))]
}

/**
 * Reads Codex rollout files. Newer Codex writes one `token_usage_record` per
 * model response with its response id; that ledger is authoritative for the
 * rest of the turn. Older rollouts only have `token_count` events with
 * cumulative counters: each one whose total moved bills its
 * `last_token_usage`, keyed by session, time and counters so a resumed copy of
 * the same rollout counts once. A lower total counts as a counter restart
 * only when it is later than the last one; otherwise it is a replay. A forked rollout starts
 * by replaying its parent's history, ledger entries included, within a second
 * of its start; those events are not billed.
 */
export function createCodexUsageParser(): TranscriptLineParser {
  const state: CodexParserState = {
    sawSessionMeta: false,
    sessionId: '',
    model: '',
    requestLedgerActive: false,
    lastCountSignature: null,
    baseline: null,
    baselineAtMs: 0,
    forkCopyAnchorMs: null,
    occurrences: new Map(),
  }
  return {
    parseLine(line) {
      const entry = parseJsonObject(line)
      if (entry === undefined) return null
      const payload = objectField(entry.payload)
      if (payload === undefined) return []
      if (entry.type === 'session_meta') return readSessionMeta(state, entry, payload)
      if (entry.type === 'turn_context') {
        state.requestLedgerActive = false
        state.model = stringField(payload.model) ?? state.model
        return []
      }
      if (entry.type === 'token_usage_record') return readRequestLedger(state, entry, payload)
      if (entry.type === 'event_msg' && payload.type === 'token_count') return readTokenCount(state, entry, payload)
      return []
    },
  }
}

/** Codex keeps rollouts under `$CODEX_HOME/sessions` and moves old ones to `archived_sessions`. */
export const codexUsageReader: TranscriptUsageReader = {
  provider: 'codex',
  roots(env, homeDir) {
    const configured = env.CODEX_HOME?.trim()
    let codexHome = path.join(homeDir, '.codex')
    if (configured !== undefined && configured !== '') codexHome = configured
    return [path.join(codexHome, 'sessions'), path.join(codexHome, 'archived_sessions')]
  },
  markers: ['"session_meta"', '"turn_context"', '"token_usage_record"', '"token_count"'],
  createParser: createCodexUsageParser,
}
