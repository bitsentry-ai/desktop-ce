import { RunbookExecutionService } from "../../src/features/runbooks/desktop-runbook-execution.service";
import type { RunbookResultPersistence } from "../../src/features/runbooks/desktop-runbook-result.store";
import type {
  RunbookActionRecord,
  RunbookExecutionRecord,
  RunbookRecord,
} from "../../src/features/runbooks/desktop-runbook.types";

export function createResultStore(): RunbookResultPersistence {
  let snapshot: RunbookExecutionRecord | null = null;
  return {
    createRunbookResultSession: async (input) => {
      snapshot = structuredClone(input.snapshot);
    },
    saveExecutionSnapshot: async (_resultId, nextSnapshot) => {
      snapshot = structuredClone(nextSnapshot);
    },
    applyExecutionSnapshotEvent: async (_resultId, input) => {
      snapshot = structuredClone(input.snapshot);
      return "accepted";
    },
    getExecutionSnapshotByExecutionId: async () =>
      snapshot === null ? null : structuredClone(snapshot),
    getExecutionSnapshotByResultId: async () =>
      snapshot === null ? null : structuredClone(snapshot),
    getExecutionByRequestKey: async () => null,
    getLatestExecutionSnapshotByIncidentThreadId: async () => null,
    getLatestExecutionByIncidentThreadId: async () => null,
    touchExecutionHeartbeat: async () => {},
    requestExecutionCancellation: async () => false,
    isExecutionCancellationRequested: async () => false,
    completeExecutionControl: async () => {},
    markStaleRunningSessionsFailed: async () => 0,
  };
}

// An External Source step stands in for any earlier host action: `received` lists what the source and the LLM providers were sent.
export function makeProviderRunbook(id: string, providerKey: RunbookActionRecord["llmProviderKey"]): RunbookRecord {
  return {
    id,
    title: "Provider refusal",
    description: "Queries a source, then asks an LLM.",
    revisionNumber: 1,
    actions: [
      {
        id: "query-step",
        type: "external_source",
        title: "Query source",
        sourceId: "source-1",
        query: "errors last hour",
      },
      {
        id: "llm-step",
        type: "llm",
        title: "Summarize",
        prompt: "Summarize the errors.",
        llmProviderKey: providerKey,
      },
    ],
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  };
}

export function createProviderService(runbook: RunbookRecord, defaultProviderKey: string | null) {
  const received: string[] = [];
  const store = createResultStore();
  const service = new RunbookExecutionService(
    { getRunbookOrThrow: async () => runbook } as never,
    { loadResolvedGlobals: async () => ({ definitions: [], values: {} }) } as never,
    {
      chatWithTools: async () => {
        received.push("remote LLM");
        return { content: "Remote result" };
      },
      getDefaultProviderKey: async () => defaultProviderKey,
    },
    {
      execute: async ({ sourceId, query }) => {
        received.push(`${sourceId}: ${query}`);
        return "3 errors";
      },
    },
    store,
    () => null,
    { edition: "ce" },
    {
      execute: async (provider) => {
        received.push(provider);
        return { output: "Local result", exitCode: 0 };
      },
    },
    {} as never,
  );
  return { service, store, received };
}
