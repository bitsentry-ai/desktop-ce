import { z } from "zod";

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject
export type JsonObject = { [key: string]: JsonValue | undefined }

const jsonValueSchemaDefinition: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchemaDefinition),
    z.record(z.string(), jsonValueSchemaDefinition),
  ]),
)

/** Any JSON-serializable value: the contract for data stored or sent as JSON text. */
export const jsonValueSchema = jsonValueSchemaDefinition

/** A JSON object: the contract for data stored or sent as a JSON object. */
export const jsonObjectSchema: z.ZodType<JsonObject> = z.record(z.string(), jsonValueSchema)

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return true
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue)
  }
  if (typeof value === 'object') {
    return Object.values(value).every(isOptionalJsonObjectValue)
  }
  return false
}

function isOptionalJsonObjectValue(value: unknown): value is JsonValue | undefined {
  return value === undefined || isJsonValue(value)
}

/** True when the value is a plain object whose values are all JSON values. */
export function isJsonObject(value: unknown): value is JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  return Object.values(value).every(isOptionalJsonObjectValue)
}
