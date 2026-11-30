import log from 'electron-log'
import {
  type CodingAgentsErrorContext,
  createDesktopCodingAgentBindings,
} from '@bitsentry-ce/coding-agents'
import {
  addBreadcrumb,
  captureException as captureDesktopSentryException,
  captureMessage as captureDesktopSentryMessage,
} from './desktop-sentry.js'

export type {
  ClaudeCodeExecutionOptions,
  CodingAgentsSettingsStore,
  CodexDebugRecorder,
  CodexExecutionOptions,
  OpenCodeDebugRecorder,
  OpenCodeExecutionOptions,
} from '@bitsentry-ce/coding-agents'
export {
  codexStreamDeltasFromNotification,
  normalizeCodexExecutionError,
} from '@bitsentry-ce/coding-agents'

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
    const sentryContext: Record<string, unknown> = { ...context }
    captureDesktopSentryException(
      error,
      sentryContext,
    )
  },
})

export function isCodingAgentDebugEnabled() { return desktopCodingAgentBindings.isCodingAgentDebugEnabled(); }

export function isLocalCodingAgentDeltaStreamingEnabled() { return desktopCodingAgentBindings.isLocalCodingAgentDeltaStreamingEnabled(); }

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
