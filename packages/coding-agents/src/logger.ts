import defaultLog from 'electron-log'
import { asRecord } from '@bitsentry-ce/agent-providers'
import { setAgentProvidersLogger } from '@bitsentry-ce/agent-providers/logger'
import { redactStderrSecrets } from '@bitsentry-ce/agent-providers/process'

const TEST_LOGGER_KEY = '__BITSENTRY_CODING_AGENTS_LOGGER__'

export interface CodingAgentsLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

type CodingAgentsGlobal = typeof globalThis & {
  __BITSENTRY_CODING_AGENTS_LOGGER__?: CodingAgentsLogger
}

let activeLogger: CodingAgentsLogger = defaultLog

function getLogger(): CodingAgentsLogger {
  const globalLogger = (globalThis as CodingAgentsGlobal).__BITSENTRY_CODING_AGENTS_LOGGER__
  if (globalLogger !== undefined) {
    return globalLogger
  }
  return activeLogger
}

/** Errors and lines often repeat what a CLI printed, so no log call has to remember to redact them. */
function redactLogValue<T>(value: T): T | string | object {
  if (typeof value === 'string') return redactStderrSecrets(value)
  if (value instanceof Error) {
    const text = redactStderrSecrets(value.stack ?? value.message)
    return value.cause === undefined ? text : `${text}\nCaused by: ${String(redactLogValue(value.cause))}`
  }
  if (Array.isArray(value)) return value.map(redactLogValue)
  const details = asRecord(value)
  if (details === undefined) return value
  return Object.fromEntries(Object.entries(details).map(([key, detail]) => [key, redactLogValue(detail)]))
}

export const codingAgentsLogger: CodingAgentsLogger = {
  info: (...args) => { getLogger().info(...args.map(redactLogValue)) },
  warn: (...args) => { getLogger().warn(...args.map(redactLogValue)) },
  error: (...args) => { getLogger().error(...args.map(redactLogValue)) },
}

setAgentProvidersLogger(codingAgentsLogger)

export function setCodingAgentsLoggerForTesting(logger: CodingAgentsLogger): void {
  activeLogger = logger
  ;(globalThis as CodingAgentsGlobal)[TEST_LOGGER_KEY] = logger
  setAgentProvidersLogger(codingAgentsLogger)
}
