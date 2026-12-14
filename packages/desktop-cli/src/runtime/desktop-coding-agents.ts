import log from 'electron-log'
import { createDesktopCodingAgentBindings } from '@bitsentry-ce/coding-agents/createDesktopCodingAgentBindings'
import type {
  CodingAgentsErrorContext,
  CodingAgentsSettingsStore,
} from '@bitsentry-ce/coding-agents/coding-agents-provider.service'
import type { ClaudeCodeExecutionOptions } from '@bitsentry-ce/coding-agents/claude-code-provider.service'
import {
  codexStreamDeltasFromNotification,
  normalizeCodexExecutionError,
  type CodexExecutionOptions,
} from '@bitsentry-ce/coding-agents/codex-provider.service'
import type {
  OpenCodeExecutionOptions,
} from '@bitsentry-ce/coding-agents/opencode-provider.service'
import {
  addBreadcrumb,
  captureException as captureDesktopSentryException,
  captureMessage as captureDesktopSentryMessage,
} from './desktop-sentry.js'

export type {
  ClaudeCodeExecutionOptions,
  CodingAgentsSettingsStore,
  CodexExecutionOptions,
  OpenCodeExecutionOptions,
}
export {
  codexStreamDeltasFromNotification,
  normalizeCodexExecutionError,
}

const desktopCodingAgentBindings = createDesktopCodingAgentBindings({
  log,
  addBreadcrumb,
  captureMessage(message: string, level: string) {
    let sentryLevel: 'info' | 'warning' | 'error' = 'info'
    if (level === 'warning' || level === 'error') {
      sentryLevel = level
    }
    captureDesktopSentryMessage(
      message,
      sentryLevel,
    )
  },
  captureException(error: unknown, context: CodingAgentsErrorContext) {
    const sentryContext = { ...context }
    captureDesktopSentryException(
      error,
      sentryContext,
    )
  },
})

export function isCodingAgentDebugEnabled() { return desktopCodingAgentBindings.isCodingAgentDebugEnabled(); }

export function recordCodingAgentDebugEvent(...args: Parameters<typeof desktopCodingAgentBindings.recordCodingAgentDebugEvent>) {
    desktopCodingAgentBindings.recordCodingAgentDebugEvent(...args)
  }

export function recordCodingAgentDebugAnomaly(...args: Parameters<typeof desktopCodingAgentBindings.recordCodingAgentDebugAnomaly>) {
    desktopCodingAgentBindings.recordCodingAgentDebugAnomaly(...args)
  }

export function executeClaudeCode(...args: Parameters<typeof desktopCodingAgentBindings.executeClaudeCode>) { return desktopCodingAgentBindings.executeClaudeCode(...args); }
export function executeCodex(...args: Parameters<typeof desktopCodingAgentBindings.executeCodex>) { return desktopCodingAgentBindings.executeCodex(...args); }
export function executeOpenCode(...args: Parameters<typeof desktopCodingAgentBindings.executeOpenCode>) { return desktopCodingAgentBindings.executeOpenCode(...args); }
export const CodingAgentsProviderService =
  desktopCodingAgentBindings.CodingAgentsProviderService
