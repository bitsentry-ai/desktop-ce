import type { AgentRuntimeRunbookGateway } from "@bitsentry-ce/coding-agents";

export function createAgentRuntimeRunbookGateway(
  overrides: Partial<AgentRuntimeRunbookGateway> = {},
): AgentRuntimeRunbookGateway {
  return {
    listExecutable: async () => [],
    getRunbookContext: async () => {
      throw new Error("Unexpected runbook context request");
    },
    start: async () => {
      throw new Error("Unexpected runbook start");
    },
    get: async () => null,
    getLatestForIncidentThread: async () => null,
    waitForCompletion: async () => null,
    subscribe: () => () => {},
    cancel: async () => {},
    ...overrides,
  };
}
