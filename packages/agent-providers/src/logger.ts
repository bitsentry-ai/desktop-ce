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

type AgentProvidersLoggerGlobal = typeof globalThis & {
  __BITSENTRY_AGENT_PROVIDERS_LOGGER__?: AgentProvidersLogger
}

function readGlobalLogger(): AgentProvidersLogger | undefined {
  return (globalThis as AgentProvidersLoggerGlobal).__BITSENTRY_AGENT_PROVIDERS_LOGGER__
}

export function getAgentProvidersLogger(): AgentProvidersLogger {
  return readGlobalLogger() ?? NOOP_LOGGER
}

export function setAgentProvidersLogger(logger: AgentProvidersLogger): void {
  (globalThis as AgentProvidersLoggerGlobal).__BITSENTRY_AGENT_PROVIDERS_LOGGER__ = logger
}

export const agentProvidersLogger: AgentProvidersLogger = {
  info: (...args) => { getAgentProvidersLogger().info(...args) },
  warn: (...args) => { getAgentProvidersLogger().warn(...args) },
  error: (...args) => { getAgentProvidersLogger().error(...args) },
}
