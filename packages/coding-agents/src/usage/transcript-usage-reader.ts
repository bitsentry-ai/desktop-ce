import type { AgentProviderKey, AgentUsageRecord } from '@bitsentry-ce/core/features/agent-usage'
import { isJsonObject, type JsonObject, type JsonValue } from '@bitsentry-ce/core/shared/json'

/** Parses one transcript file line by line. Keeps state across lines of the same file. */
export interface TranscriptLineParser {
  /** Records the line holds, an empty list for lines without usage, or null for a usage line it cannot read. */
  parseLine(line: string): AgentUsageRecord[] | null
}

/** A provider whose usage lives in JSON Lines transcripts under one or more folders. */
export interface TranscriptUsageReader {
  provider: AgentProviderKey
  roots(env: NodeJS.ProcessEnv, homeDir: string): string[]
  /** Substrings a line must hold to be worth parsing. */
  markers: readonly string[]
  createParser(): TranscriptLineParser
}

/** A non-negative integer token count, or undefined when the field is not one. */
export function tokenCount(value: JsonValue | undefined): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value
  return undefined
}

export function parseTimestampMs(value: JsonValue | undefined): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) return undefined
  return parsed
}

export function objectField(value: JsonValue | undefined): JsonObject | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value
  return undefined
}

export function stringField(value: JsonValue | undefined): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value
  return undefined
}

/** The JSON object on a line, or undefined when the line is not a JSON object. */
export function parseJsonObject(line: string): JsonObject | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    if (isJsonObject(parsed)) return parsed
    return undefined
  } catch {
    return undefined
  }
}
