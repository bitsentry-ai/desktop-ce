import type {
  AgentProviderKey,
  CLIProbeErrorKind,
  CLIProbeResult,
  CliCompatibilityStatus,
  ProviderStreamDelta,
  ProviderTokenUsage,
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

export type LocalAiTokenUsage = ProviderTokenUsage
export type LocalAiStreamDelta = ProviderStreamDelta

export interface LocalAiExecutionResult {
  output: string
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
