import { z } from "zod";

export const localAiProviderKeySchema = z.enum([
  "claude_code",
  "codex",
  "opencode",
  "cursor",
]);
export type LocalAiProviderKey = z.infer<typeof localAiProviderKeySchema>
export const cliProbeErrorKindSchema = z.enum([
  "not_installed",
  "not_executable",
  "timed_out",
  "unauthenticated",
  "incompatible_version",
  "app_server_init_failed",
  "invalid_response",
  "subprocess_exited",
]);

export type CLIProbeErrorKind =
  z.infer<typeof cliProbeErrorKindSchema>

export interface CLIProbeResult {
  installed: boolean
  version: string | null
  auth: { status: 'authenticated' | 'unauthenticated' | 'unknown' }
  status: 'ready' | 'error' | 'warning'
  errorKind?: CLIProbeErrorKind
  message?: string
}

export interface ClaudeCodeSettings {
  enabled: boolean
  binaryPath: string
  lastProbe?: CLIProbeResult
}

export interface CodexSettings {
  enabled: boolean
  binaryPath: string
  codexArgs?: string[]
  lastProbe?: CLIProbeResult
}

export interface OpenCodeSettings {
  enabled: boolean
  binaryPath: string
  opencodeArgs?: string[]
  lastProbe?: CLIProbeResult
}

export interface CursorSettings {
  enabled: boolean
  binaryPath: string
  lastProbe?: CLIProbeResult
}

export interface LocalAiSettings {
  claudeCode: ClaudeCodeSettings
  codex: CodexSettings
  opencode: OpenCodeSettings
  cursor: CursorSettings
}

export const DEFAULT_LOCAL_AI_SETTINGS: LocalAiSettings = {
  claudeCode: {
    enabled: false,
    binaryPath: 'claude',
  },
  codex: {
    enabled: false,
    binaryPath: 'codex',
  },
  opencode: {
    enabled: false,
    binaryPath: 'opencode',
  },
  cursor: {
    enabled: false,
    binaryPath: 'cursor-agent',
  },
}

/**
 * The running turn can take a steer through `steer`, or no longer can when it
 * is null. Only providers with a mid-turn input API send this.
 */
export interface LocalAiSteerHandleDelta {
  type: 'steer_handle'
  steer: ((text: string) => Promise<void>) | null
}

export type LocalAiStreamDelta =
  | {
      type: 'text' | 'reasoning' | 'tool_start' | 'tool_end' | 'command_output' | 'status'
      text?: string
      toolName?: string
      status?: 'started' | 'completed' | 'failed' | 'cancelled'
    }
  | LocalAiTokenUsageDelta
  | LocalAiSteerHandleDelta

export interface LocalAiTokenUsage {
  inputTokens: number
  outputTokens: number
  contextTokens?: number
  contextLimit?: number
}

export interface LocalAiExecutionResult {
  output: string
  /**
   * Structured host calls returned by a CLI-native protocol. Text-only CLIs
   * leave this undefined and the adapter validates their JSON response envelope.
   */
  toolCalls?: import('@bitsentry-ce/core/features/agent-runtime').AgentToolCall[]
  sessionId?: string
  threadId?: string
  resumeCursor?: unknown
  exitCode?: number
  tokenUsage?: LocalAiTokenUsage
  /**
   * Why the provider produced no usable output, when it reported one.
   * Callers use this to fail loudly instead of returning an empty result.
   */
  error?: string
}

export interface LocalAiHostToolDefinition {
  name: string
  description: string
  inputShape: import('zod').ZodRawShape
}

export interface LocalAiHostToolTransport {
  tools: readonly LocalAiHostToolDefinition[]
  execute(
    toolCall: import('@bitsentry-ce/core/features/agent-runtime').AgentToolCall,
  ): Promise<import('@bitsentry-ce/core/features/agent-runtime').AgentToolResult>
}

export interface LocalAiTokenUsageDelta {
  type: 'token_usage'
  tokenUsage: LocalAiTokenUsage
}
