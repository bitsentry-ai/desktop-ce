import type { JsonObject } from './json.types.js'
export interface CodingAgentsDebugRecorder {
  recordEvent(stage: string, data: JsonObject): void
  recordAnomaly(stage: string, data: JsonObject): void
}
