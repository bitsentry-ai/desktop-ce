import { z } from 'zod'

export const agentProviderKeySchema = z.enum(['claude_code', 'codex', 'opencode', 'antigravity'])
export type AgentProviderKey = z.infer<typeof agentProviderKeySchema>

/** `runbook-only` is never chosen by a user: it is the level of every turn that has BitSentry host tools attached. */
export const accessLevelSchema = z.enum(['auto-accept-edits', 'full-access', 'runbook-only'])
export type AccessLevel = z.infer<typeof accessLevelSchema>

type JsonPrimitive = string | number | boolean | null
/** A value that survives a JSON round trip. */
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject
/** A JSON object, such as a decoded JSON-RPC payload. */
export type JsonObject = { [key: string]: JsonValue }
/** A JSON object being built for sending; `undefined` properties are dropped by `JSON.stringify`. */
export type JsonInputObject = { [key: string]: JsonInputValue | undefined }
/** A value being built for sending as JSON. */
export type JsonInputValue = JsonPrimitive | JsonInputValue[] | JsonInputObject

export const DEFAULT_ACCESS_LEVEL: AccessLevel = 'auto-accept-edits'

export function normalizeAccessLevel(value: unknown): AccessLevel {
  const parsed = accessLevelSchema.safeParse(value)
  return parsed.success ? parsed.data : DEFAULT_ACCESS_LEVEL
}

/** A turn with host tools may only call those tools, whatever access level the user chose. */
export function resolveAccessLevel(value: unknown, hasHostTools: boolean): AccessLevel {
  return hasHostTools ? 'runbook-only' : normalizeAccessLevel(value)
}

export const cliProbeErrorKindSchema = z.enum([
  'not_installed',
  'not_executable',
  'timed_out',
  'unauthenticated',
  'incompatible_version',
  'app_server_init_failed',
  'invalid_response',
  'subprocess_exited',
])
export type CLIProbeErrorKind = z.infer<typeof cliProbeErrorKindSchema>

export const cliCompatibilityStatusSchema = z.enum([
  'recommended',
  'supported',
  'unsupported',
  'broken',
  'unknown',
])
export type CliCompatibilityStatus = z.infer<typeof cliCompatibilityStatusSchema>

export interface CLIProbeResult {
  installed: boolean
  version: string | null
  auth: { status: 'authenticated' | 'unauthenticated' | 'unknown' }
  status: 'ready' | 'error' | 'warning'
  errorKind?: CLIProbeErrorKind
  message?: string
  /** The program that runs instead, when the configured path does not work. */
  replacementPath?: string
  compatibility?: CliCompatibilityStatus
}

export interface ProviderTokenUsage {
  inputTokens: number
  outputTokens: number
  cachedInputTokens?: number
  cacheCreationTokens?: number
  reasoningTokens?: number
  contextTokens?: number
  contextLimit?: number
}

export interface ProviderSteerHandleDelta {
  type: 'steer_handle'
  steer: ((text: string) => Promise<void>) | null
}

export interface ProviderTokenUsageDelta {
  type: 'token_usage'
  tokenUsage: ProviderTokenUsage
}

export type ProviderStreamDelta =
  | {
      type: 'text' | 'reasoning' | 'tool_start' | 'tool_end' | 'command_output' | 'status'
      text?: string
      toolName?: string
      status?: 'started' | 'completed' | 'failed' | 'cancelled'
    }
  | ProviderTokenUsageDelta
  | ProviderSteerHandleDelta

export interface ProviderExecutionResult {
  output: string
  sessionId?: string
  threadId?: string
  resumeCursor?: unknown
  exitCode?: number
  tokenUsage?: ProviderTokenUsage
  error?: string
}

export interface ProviderDebugRecorder {
  recordEvent(stage: string, data: JsonInputObject): void
  recordAnomaly(stage: string, data: JsonInputObject): void
}

export interface ProviderMcpIdentity {
  token: string
  contextId: string
}

/**
 * Generic MCP stdio/HTTP endpoint contract shared by all coding-agent providers.
 * Host apps can attach extra scoped metadata via intersection types.
 */
export interface ProviderMcpEndpoint {
  url: string
  token: string
  contextId: string
  command: string
  args: string[]
  env: Record<string, string>
  agentSessionId: string
  bindIdentity: (identity: ProviderMcpIdentity) => () => void
}

export interface StdioMcpServerConfig {
  type?: 'stdio'
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
}

export interface HttpMcpServerConfig {
  type: 'http' | 'sse'
  name: string
  url: string
  headers?: Record<string, string>
}

export interface AcpMcpServerConfig {
  type: 'acp'
  name: string
  serverId: string
}

export type McpServerConfig =
  | StdioMcpServerConfig
  | HttpMcpServerConfig
  | AcpMcpServerConfig

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Narrows a decoded JSON value to an object, or returns undefined. */
export function asRecord(value: unknown): JsonObject | undefined {
  if (!isRecord(value)) return undefined
  return value as JsonObject
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

const ANSWER_CUT =
  /^(incomplete|failed|abort)$|(^|_)length$|max_(output_)?tokens|context_window|system_resource|error|content.filter|refusal|safety/i

/** An error when the reason a model gave for stopping means that its answer has no end. */
export function answerCutError(stopReason: unknown): string | undefined {
  const reason = asString(stopReason)
  return reason !== undefined && ANSWER_CUT.test(reason) ? `The answer stopped before its end (${reason})` : undefined
}

export function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
