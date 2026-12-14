import { z } from 'zod'
import type { JsonObject } from '../types.js'

export type AcpJsonRpcId = string | number | null

export const acpToolKindSchema = z.enum([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
])
export type AcpToolKind = z.infer<typeof acpToolKindSchema>

export const acpPermissionOptionKindSchema = z.enum([
  'allow_once',
  'allow_always',
  'reject_once',
  'reject_always',
])
export type AcpPermissionOptionKind = z.infer<typeof acpPermissionOptionKindSchema>

export interface AcpPermissionOption {
  kind: AcpPermissionOptionKind
  optionId: string
  name?: string
}

export type AcpPermissionResponse = {
  outcome:
    | { outcome: 'cancelled' }
    | { outcome: 'selected'; optionId: string }
}

export interface AcpClientCapabilities {
  fs?: {
    readTextFile?: boolean
    writeTextFile?: boolean
  }
  terminal?: boolean
  _meta?: JsonObject
}

export interface AcpClientInfo {
  name: string
  title?: string
  version: string
}

export interface AcpAuthMethod {
  id: string
  name?: string
  description?: string
  type?: 'agent' | 'env_var' | 'terminal'
}

export interface AcpAgentCapabilities {
  mcpCapabilities?: {
    acp?: boolean
    http?: boolean
    sse?: boolean
    stdio?: boolean
  }
  sessionCapabilities?: {
    resume?: boolean | JsonObject
  }
}

export interface AcpInitializeResult {
  protocolVersion: number
  agentInfo?: {
    name?: string
    title?: string
    version?: string
  }
  agentCapabilities: AcpAgentCapabilities
  authMethods: AcpAuthMethod[]
  raw: JsonObject
}

export interface AcpConfigOptionChoice {
  value: string
  name?: string
  description?: string
}

export interface AcpConfigOption {
  id: string
  type: 'select' | 'boolean'
  name?: string
  description?: string
  category?: string
  currentValue?: string | boolean
  options?: AcpConfigOptionChoice[]
}

export interface AcpSessionResult {
  sessionId: string
  configOptions: AcpConfigOption[]
  modelIds: string[]
  raw: JsonObject
}

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string; uri?: string }
  | { type: 'audio'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name?: string; title?: string; description?: string }
  | { type: 'resource'; resource: { uri?: string; text?: string; mimeType?: string } }

export type AcpStopReason =
  | 'end_turn'
  | 'cancelled'
  | 'refusal'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'error'
  | string

export interface AcpPromptUsage {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  reasoningTokens?: number
  totalTokens?: number
  contextLimit?: number
}

export interface AcpPromptResult {
  stopReason: AcpStopReason
  usage?: AcpPromptUsage
  error?: string
  raw: JsonObject
}

export interface AcpToolCallLocation {
  path: string
  line?: number
}

export interface AcpToolCallIdentity {
  name?: string
  title?: string
  kind?: string
  status?: string
  hasRawInput: boolean
  locations?: AcpToolCallLocation[]
}

export const acpNormalizedToolStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'failed', 'cancelled'])
export type AcpNormalizedToolStatus = z.infer<typeof acpNormalizedToolStatusSchema>

export type AcpSessionEvent =
  | { type: 'message_chunk'; sessionId?: string; text: string; messageId?: string }
  | { type: 'thought_chunk'; sessionId?: string; text: string }
  | { type: 'message'; sessionId?: string; text: string; messageId?: string }
  | { type: 'thought'; sessionId?: string; text: string }
  | {
      type: 'tool_call'
      sessionId?: string
      toolCallId?: string
      name?: string
      title: string
      kind?: string
      status: AcpNormalizedToolStatus
      contentText?: string
      locations?: AcpToolCallLocation[]
    }
  | {
      type: 'tool_call_update'
      sessionId?: string
      toolCallId?: string
      title?: string
      kind?: string
      status?: AcpNormalizedToolStatus
      contentText?: string
      locations?: AcpToolCallLocation[]
    }
  | { type: 'tool_call_content_chunk'; sessionId?: string; toolCallId?: string; text: string }
  | { type: 'config_options_updated'; sessionId?: string; rawConfigOptions: unknown[] }
  | { type: 'usage_updated'; sessionId?: string; used?: number; size?: number }
  | { type: 'terminal_output_chunk'; sessionId?: string; terminalId?: string; text: string }
  | { type: 'unknown'; sessionId?: string; sessionUpdate: string; raw: JsonObject }

export interface AcpNotificationMessage {
  method: string
  params: unknown
}

export interface AcpServerRequestMessage {
  id: AcpJsonRpcId
  method: string
  params: unknown
}
