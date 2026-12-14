import defaultLog from 'electron-log'
import { setAgentProvidersLogger } from '@bitsentry-ce/agent-providers/logger'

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

export const codingAgentsLogger: CodingAgentsLogger = {
  info: (...args) => { getLogger().info(...args); },
  warn: (...args) => { getLogger().warn(...args); },
  error: (...args) => { getLogger().error(...args); },
}

setAgentProvidersLogger(codingAgentsLogger)

export function setCodingAgentsLoggerForTesting(logger: CodingAgentsLogger): void {
  activeLogger = logger
  ;(globalThis as CodingAgentsGlobal)[TEST_LOGGER_KEY] = logger
  setAgentProvidersLogger(codingAgentsLogger)
}
