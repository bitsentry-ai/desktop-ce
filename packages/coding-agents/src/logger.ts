import { inspect } from 'node:util'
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
function writeRedacted(level: keyof CodingAgentsLogger, args: unknown[]): void {
  const redactText = <T>(value: T): T | string => (typeof value === 'string' ? redactStderrSecrets(value) : value)
  getLogger()[level](...args.map((arg) => {
    if (arg instanceof Error) return redactText(inspect(arg))
    const details = asRecord(arg)
    if (details === undefined) return redactText(arg)
    return Object.fromEntries(Object.entries(details).map(([key, value]) => [key, redactText(value)]))
  }))
}

export const codingAgentsLogger: CodingAgentsLogger = {
  info: (...args) => { writeRedacted('info', args) },
  warn: (...args) => { writeRedacted('warn', args) },
  error: (...args) => { writeRedacted('error', args) },
}

setAgentProvidersLogger(codingAgentsLogger)

export function setCodingAgentsLoggerForTesting(logger: CodingAgentsLogger): void {
  activeLogger = logger
  ;(globalThis as CodingAgentsGlobal)[TEST_LOGGER_KEY] = logger
  setAgentProvidersLogger(codingAgentsLogger)
}
