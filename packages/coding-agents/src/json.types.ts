import type { zodToJsonSchema } from '@alcyone-labs/zod-to-json-schema'

export type { JsonInputObject, JsonObject, JsonValue } from '@bitsentry-ce/core/shared/json'
export type ToolJsonSchema = ReturnType<typeof zodToJsonSchema>
