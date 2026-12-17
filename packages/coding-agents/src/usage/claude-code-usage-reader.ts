import path from 'node:path'
import type { AgentUsageRecord } from '@bitsentry-ce/core/features/agent-usage'
import type { JsonObject, JsonValue } from '@bitsentry-ce/core/shared/json'
import {
  objectField,
  parseJsonObject,
  parseTimestampMs,
  stringField,
  tokenCount,
  type TranscriptUsageReader,
} from './transcript-usage-reader.js'

const CLAUDE_SYNTHETIC_MODEL = '<synthetic>'

interface ClaudeCallTokens {
  uncachedInput: number
  cachedInput: number
  cacheWrite: number
  cacheWrite1h: number
  output: number
}

function readCallTokens(usage: JsonObject): ClaudeCallTokens | null {
  const uncachedInput = tokenCount(usage.input_tokens)
  const output = tokenCount(usage.output_tokens)
  const cachedInput = tokenCount(usage.cache_read_input_tokens ?? 0)
  const cacheWrite = tokenCount(usage.cache_creation_input_tokens ?? 0)
  const cacheWrite1h = tokenCount(objectField(usage.cache_creation)?.ephemeral_1h_input_tokens ?? 0)
  if (
    uncachedInput === undefined ||
    output === undefined ||
    cachedInput === undefined ||
    cacheWrite === undefined ||
    cacheWrite1h === undefined
  ) {
    return null
  }
  return { uncachedInput, cachedInput, cacheWrite, cacheWrite1h: Math.min(cacheWrite1h, cacheWrite), output }
}

function reportedCost(value: JsonValue | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  return null
}

function advisorRecords(usage: JsonObject, executor: AgentUsageRecord): AgentUsageRecord[] | null {
  const iterations = usage.iterations
  if (!Array.isArray(iterations)) return []
  const records: AgentUsageRecord[] = []
  for (const [index, iteration] of iterations.entries()) {
    const advisor = objectField(iteration)
    if (advisor?.type !== 'advisor_message') continue
    const model = stringField(advisor.model)
    if (model === undefined || model === CLAUDE_SYNTHETIC_MODEL) continue
    const tokens = readCallTokens(advisor)
    if (tokens === null) return null
    records.push({
      ...executor,
      ...tokens,
      model,
      reportedCostUsd: null,
      dedupeKey: executor.dedupeKey === null ? null : `${executor.dedupeKey}:advisor:${String(index)}`,
    })
  }
  return records
}

/**
 * Reads one Claude Code transcript line. Claude Code writes an assistant
 * message once per content block, so every copy carries the same message and
 * request id; those ids are the dedupe key. Advisor calls run on their own
 * model and appear only under `usage.iterations`, so each becomes its own record.
 */
export function parseClaudeCodeUsageLine(line: string): AgentUsageRecord[] | null {
  const entry = parseJsonObject(line)
  if (entry === undefined) return null
  if (entry.type !== 'assistant') return []
  const message = objectField(entry.message)
  const usage = objectField(message?.usage)
  if (message === undefined || usage === undefined) return []
  const model = stringField(message.model)
  if (model === CLAUDE_SYNTHETIC_MODEL) return []
  const timestampMs = parseTimestampMs(entry.timestamp)
  const tokens = readCallTokens(usage)
  if (model === undefined || timestampMs === undefined || tokens === null) return null

  const messageId = stringField(message.id)
  const requestId = stringField(entry.requestId)
  let dedupeKey: string | null = null
  if (messageId !== undefined || requestId !== undefined) {
    dedupeKey = `claude_code:${messageId ?? ''}:${requestId ?? ''}`
  }
  const executor: AgentUsageRecord = {
    provider: 'claude_code',
    timestampMs,
    model,
    sessionId: stringField(entry.sessionId) ?? '',
    dedupeKey,
    reportedCostUsd: reportedCost(entry.costUSD),
    ...tokens,
  }
  const advisors = advisorRecords(usage, executor)
  if (advisors === null) return null
  return [executor, ...advisors]
}

/** Claude Code keeps one JSON Lines transcript per session under `<config dir>/projects`. */
export const claudeCodeUsageReader: TranscriptUsageReader = {
  provider: 'claude_code',
  roots(env, homeDir) {
    const configured = env.CLAUDE_CONFIG_DIR?.trim()
    if (configured !== undefined && configured !== '') {
      return [path.join(configured, 'projects')]
    }
    return [path.join(homeDir, '.claude', 'projects'), path.join(homeDir, '.config', 'claude', 'projects')]
  },
  markers: ['"usage"'],
  createParser: () => ({ parseLine: parseClaudeCodeUsageLine }),
}
