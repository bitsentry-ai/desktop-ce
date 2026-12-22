import { describe, expect, it } from "vitest";

import { RunbookExecutionService } from "../src/features/runbooks/desktop-runbook-execution.service";
import type { RunbookResultPersistence } from "../src/features/runbooks/desktop-runbook-result.store";
import type {
  RunbookExecutionRecord,
  RunbookRecord,
} from "../src/features/runbooks/desktop-runbook.types";

function makeRunbook(model?: string, providerKey?: RunbookRecord["actions"][number]["llmProviderKey"]): RunbookRecord {
  return {
    id: "provider-fallback",
    title: "Provider fallback",
    description: "Runs one provider-less LLM action.",
    revisionNumber: 1,
    actions: [
      {
        id: "llm-step",
        type: "llm",
        title: "Summarize",
        prompt: "Summarize the incident.",
        llmProviderKey: providerKey,
        llmModel: model,
      },
    ],
    createdAt: "2026-08-03T00:00:00.000Z",
    updatedAt: "2026-08-03T00:00:00.000Z",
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

function createService(
  defaultProviderKey: string | null,
  runbook: RunbookRecord,
) {
  return new RunbookExecutionService(
    { getRunbookOrThrow: async () => runbook } as never,
    {
      loadResolvedGlobals: async () => ({ definitions: [], values: {} }),
    } as never,
    {
      chatWithTools: async () => ({ content: "Remote provider result" }),
      getDefaultProviderKey: async (model?: string) => {
        const isClaude = model?.startsWith("claude") === true;
        return isClaude ? "claude_code" : defaultProviderKey;
      },
    },
    {} as never,
    createResultStore(),
    () => null,
    { edition: "ce" },
    {
      execute: async (
        provider,
        _prompt,
        _abortController,
        _onDelta,
        _cwd,
        model,
      ) => ({
        output: `Answered by ${provider} with ${model ?? "its default model"}`,
        exitCode: 0,
      }),
    },
    {} as never,
  );
}

describe("runbook LLM action provider fallback", () => {
  it("runs provider-less actions through the configured local provider", async () => {
    const runbook = makeRunbook();
    const service = createService("codex", runbook);
    const started = await service.start(runbook.id);

    await expect(
      service.waitForCompletion(started.executionId),
    ).resolves.toMatchObject({
      status: "completed",
      steps: [{ output: "Answered by codex with its default model" }],
    });
    await service.destroy();
  });

  it("runs a provider-less action on the provider its model belongs to", async () => {
    const runbook = makeRunbook("claude-sonnet-4-6");
    const service = createService("codex", runbook);
    const started = await service.start(runbook.id);

    await expect(
      service.waitForCompletion(started.executionId),
    ).resolves.toMatchObject({
      status: "completed",
      steps: [{ output: "Answered by claude_code with claude-sonnet-4-6" }],
    });
    await service.destroy();
  });

  it("normalizes a legacy friendly model name before local execution", async () => {
    const runbook = makeRunbook("GPT 5.6 Terra", "codex");
    const service = createService("codex", runbook);
    const started = await service.start(runbook.id);

    await expect(
      service.waitForCompletion(started.executionId),
    ).resolves.toMatchObject({
      status: "completed",
      steps: [{ output: "Answered by codex with gpt-5.6-terra" }],
    });
    await service.destroy();
  });

  it("uses the remote path when no default provider is configured", async () => {
    const runbook = makeRunbook();
    const service = createService(null, runbook);
    const started = await service.start(runbook.id);

    await expect(
      service.waitForCompletion(started.executionId),
    ).resolves.toMatchObject({
      status: "completed",
      steps: [{ output: "Remote provider result" }],
    });
    await service.destroy();
  });
});
