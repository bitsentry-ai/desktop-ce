import { describe, expect, it } from "vitest";

import { RunbookExecutionService } from "../src/features/runbooks/desktop-runbook-execution.service";
import type { RunbookResultPersistence } from "../src/features/runbooks/desktop-runbook-result.store";
import type {
  RunbookActionRecord,
  RunbookExecutionRecord,
  RunbookRecord,
} from "../src/features/runbooks/desktop-runbook.types";

const REFUSAL =
  "This runbook step uses Cursor, which BitSentry no longer supports. Choose another coding agent for the step and run it again.";

// An External Source step stands in for any earlier host action: `received` lists what the source and the LLM providers were sent.
function makeRunbook(providerKey: RunbookActionRecord["llmProviderKey"]): RunbookRecord {
  return {
    id: "retired-provider",
    title: "Retired provider",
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

function createResultStore(): RunbookResultPersistence {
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

function createService(runbook: RunbookRecord, defaultProviderKey: string | null) {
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

describe("runbook step pinned to the retired Cursor agent", () => {
  it("refuses before the execution is recorded or any earlier step runs", async () => {
    const { service, store, received } = createService(makeRunbook("cursor"), "codex");

    await expect(service.start("retired-provider")).rejects.toThrow(REFUSAL);

    expect(received).toEqual([]);
    await expect(store.getExecutionSnapshotByResultId("any")).resolves.toBeNull();
    await service.destroy();
  });

  it("fails the step without running anything when the inherited default is Cursor", async () => {
    const { service, received } = createService(makeRunbook(undefined), "cursor");
    const started = await service.start("retired-provider");

    const finished = await service.waitForCompletion(started.executionId);

    expect(finished?.status).toBe("failed");
    expect(finished?.steps[1]?.error).toBe(REFUSAL);
    expect(received).toEqual(["source-1: errors last hour"]);
    await service.destroy();
  });

  it("runs the same step on Antigravity", async () => {
    const { service, received } = createService(makeRunbook("antigravity"), null);
    const started = await service.start("retired-provider");

    await expect(service.waitForCompletion(started.executionId)).resolves.toMatchObject({
      status: "completed",
    });
    expect(received).toEqual(["source-1: errors last hour", "antigravity"]);
    await service.destroy();
  });
});
