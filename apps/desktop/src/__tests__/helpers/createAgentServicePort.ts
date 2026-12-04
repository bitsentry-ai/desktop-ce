import type { AgentServicePort } from "@bitsentry-ce/components/services/contracts";

export function createAgentServicePort(
  overrides: Partial<AgentServicePort> = {},
): AgentServicePort {
  return {
    start: async () => {
      throw new Error("Unexpected agent start");
    },
    send: async () => {
      throw new Error("Unexpected agent send");
    },
    cancel: async () => {},
    getStatus: async () => null,
    getSnapshot: async () => null,
    listRunbookAuthoringProposals: async () => [],
    approveRunbookAuthoringProposal: async () => {
      throw new Error("Unexpected proposal approval");
    },
    rejectRunbookAuthoringProposal: async () => {
      throw new Error("Unexpected proposal rejection");
    },
    requestRunbookAuthoringRevision: async () => {
      throw new Error("Unexpected proposal revision");
    },
    restoreRunbookAuthoringProposal: async () => {
      throw new Error("Unexpected proposal restore");
    },
    onEvent: () => () => {},
    ...overrides,
  };
}
