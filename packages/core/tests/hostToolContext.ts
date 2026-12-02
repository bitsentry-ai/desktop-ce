import type { HostToolContext } from "../src/features/agent-runtime/host-tools";

export function hostToolContext(
  overrides: Partial<HostToolContext> = {},
): HostToolContext {
  return {
    gateway: {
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
    },
    session: { id: "session" },
    ...overrides,
  };
}
