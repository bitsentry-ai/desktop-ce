import type {
  AgentProviderKey,
  CLIProbeErrorKind,
  CLIProbeResult,
  CliCompatibilityStatus,
  ProviderSteerHandleDelta,
  ProviderStreamDelta,
  ProviderTokenUsage,
  ProviderTokenUsageDelta,
} from '@bitsentry-ce/agent-providers'

export type LocalAiProviderKey = AgentProviderKey
export type { CLIProbeErrorKind, CLIProbeResult, CliCompatibilityStatus }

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

export interface AntigravitySettings {
  enabled: boolean
  binaryPath: string
  lastProbe?: CLIProbeResult
}

export interface LocalAiSettings {
  claudeCode: ClaudeCodeSettings
  codex: CodexSettings
  opencode: OpenCodeSettings
  antigravity: AntigravitySettings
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
  antigravity: {
    enabled: false,
    binaryPath: 'agy',
  },
}

/**
 * The running turn can take a steer through `steer`, or no longer can when it
 * is null. Only providers with a mid-turn input API send this.
 */
export type LocalAiSteerHandleDelta = ProviderSteerHandleDelta
export type LocalAiTokenUsage = ProviderTokenUsage
export type LocalAiTokenUsageDelta = ProviderTokenUsageDelta
export type LocalAiStreamDelta = ProviderStreamDelta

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
