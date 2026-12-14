import { StringDecoder } from 'node:string_decoder'
import type { Readable } from 'node:stream'
import type { JsonObject } from './json.types.js'

/**
 * Attaches a UTF-8 safe data listener to a Node Readable stream using
 * `StringDecoder` so multi-byte characters split across chunks are never
 * corrupted, and flushes any trailing bytes when the stream ends.
 */
export function attachUtf8DataListener(
  stream: Readable | null | undefined,
  onText: (text: string) => void,
): () => void {
  if (stream === null || stream === undefined) {
    return () => undefined
  }

  const decoder = new StringDecoder('utf8')
  const onData = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    if (text.length > 0) {
      onText(text)
    }
  }
  const onEnd = (): void => {
    const trailing = decoder.end()
    if (trailing.length > 0) {
      onText(trailing)
    }
  }

  stream.on('data', onData)
  stream.once('end', onEnd)

  return () => {
    stream.off('data', onData)
    stream.off('end', onEnd)
  }
}

export function asRecord(value: unknown): JsonObject | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  return value as JsonObject
}

export function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value
  }
  return []
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  return undefined
}

export function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  return undefined
}

export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return undefined
  }
  return trimmed
}

export function readString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) {
    return value
  }
  return undefined
}

export function readStringField(
  record: JsonObject | undefined,
  key: string,
): string | undefined {
  return readString(record?.[key])
}

export function firstNumberField(
  records: ReadonlyArray<JsonObject | undefined>,
  fields: readonly string[],
): number | undefined {
  for (const record of records) {
    if (record === undefined) continue
    for (const field of fields) {
      const value = asNumber(record[field])
      if (value !== undefined) {
        return value
      }
    }
  }
  return undefined
}

export function firstStringField(
  record: JsonObject | undefined,
  fields: readonly string[],
): string | undefined {
  if (record === undefined) {
    return undefined
  }
  for (const field of fields) {
    const value = asNonEmptyString(record[field])
    if (value !== undefined) {
      return value
    }
  }
  return undefined
}
