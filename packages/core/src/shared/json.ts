import { z } from 'zod'
import { isRecord } from './values'

type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject
export type JsonObject = { [key: string]: JsonValue }
export type JsonInputValue = JsonPrimitive | JsonInputValue[] | JsonInputObject
export type JsonInputObject = { [key: string]: JsonInputValue | undefined }

function isJsonPrimitive(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)
}

function jsonChildren(value: unknown): readonly unknown[] | undefined {
  if (Array.isArray(value)) return value
  if (z.util.isPlainObject(value)) return Object.values(value)
  return undefined
}

function isOmittedProperty(value: unknown, owner: unknown, allowed: boolean) {
  return allowed && value === undefined && isRecord(owner)
}

function validateJson(root: unknown, allowOmittedProperties: boolean): boolean {
  const active = new Set<object>()
  const checked = new Set<object>()
  const roots = [root]
  const stack: Array<{ values: Iterator<unknown>; owner: object }> = [{ values: roots.values(), owner: roots }]
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]
    const next = frame.values.next()
    if (next.done) {
      stack.pop()
      active.delete(frame.owner)
      checked.add(frame.owner)
      continue
    }
    const value: unknown = next.value
    if (isJsonPrimitive(value)) continue
    if (isOmittedProperty(value, frame.owner, allowOmittedProperties)) continue
    if (typeof value !== 'object' || value === null || active.has(value)) return false
    if (checked.has(value)) continue
    const children = jsonChildren(value)
    if (children === undefined) return false
    active.add(value)
    stack.push({ owner: value, values: children.values() })
  }
  return true
}

export function isJsonObject(value: unknown): value is JsonObject {
  return isRecord(value) && validateJson(value, false)
}

export function isJsonInputObject(value: unknown): value is JsonInputObject {
  return isRecord(value) && validateJson(value, true)
}

export function isJsonValue(value: unknown): value is JsonValue {
  return validateJson(value, false)
}

function isJsonInputValue(value: unknown): value is JsonInputValue {
  return validateJson(value, true)
}

export const jsonInputValueSchema = z.unknown().refine(isJsonInputValue)
export const jsonValueSchema = z.unknown().refine(isJsonValue)
export const jsonObjectSchema = z.unknown().refine(isJsonObject).meta({ type: 'object' })
export const jsonInputObjectSchema = z.unknown().refine(isJsonInputObject).meta({ type: 'object' })
