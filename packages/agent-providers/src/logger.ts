export interface AgentProvidersLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

const NOOP_LOGGER: AgentProvidersLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

let activeLogger: AgentProvidersLogger = NOOP_LOGGER

type AgentProvidersLoggerGlobal = typeof globalThis & {
  __BITSENTRY_AGENT_PROVIDERS_LOGGER__?: AgentProvidersLogger
}

function readGlobalLogger(): AgentProvidersLogger | undefined {
  return (globalThis as AgentProvidersLoggerGlobal).__BITSENTRY_AGENT_PROVIDERS_LOGGER__
}

export function getAgentProvidersLogger(): AgentProvidersLogger {
  return readGlobalLogger() ?? activeLogger
}

export function setAgentProvidersLogger(logger: AgentProvidersLogger): void {
  activeLogger = logger
  ;(globalThis as AgentProvidersLoggerGlobal).__BITSENTRY_AGENT_PROVIDERS_LOGGER__ = logger
}

export const agentProvidersLogger: AgentProvidersLogger = {
  info: (...args) => { getAgentProvidersLogger().info(...args) },
  warn: (...args) => { getAgentProvidersLogger().warn(...args) },
  error: (...args) => { getAgentProvidersLogger().error(...args) },
}
