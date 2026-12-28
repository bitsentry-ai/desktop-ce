import { describe, expect, it } from "vitest";

import { createProviderService, makeProviderRunbook } from "./support/runbook-execution-harness";

const REFUSAL = /Self-hosted OpenAI-compatible providers run in the Dashboard/;

describe("self-hosted OpenAI-compatible provider in Desktop", () => {
  it("refuses a pinned step before the execution is recorded or any earlier step runs", async () => {
    const { service, store, received } = createProviderService(makeProviderRunbook("self-hosted-provider", "openai_compatible"), "codex");

    await expect(service.start("self-hosted-provider")).rejects.toThrow(REFUSAL);

    expect(received).toEqual([]);
    await expect(store.getExecutionSnapshotByResultId("any")).resolves.toBeNull();
    await service.destroy();
  });

  it("fails the step instead of falling back when the inherited default is the self-hosted provider", async () => {
    const { service, received } = createProviderService(makeProviderRunbook("self-hosted-provider", undefined), "openai_compatible");
    const started = await service.start("self-hosted-provider");

    const finished = await service.waitForCompletion(started.executionId);

    expect(finished?.status).toBe("failed");
    expect(finished?.steps[1]?.error).toMatch(REFUSAL);
    expect(received).toEqual(["source-1: errors last hour"]);
    await service.destroy();
  });

  it.each([
    ["an explicit Desktop provider", "codex" as const, null],
    ["an inherited Desktop provider", undefined, "claude_code"],
  ])("still runs every step with %s", async (_label, providerKey, defaultProviderKey) => {
    const { service, received } = createProviderService(makeProviderRunbook("self-hosted-provider", providerKey), defaultProviderKey);
    const started = await service.start("self-hosted-provider");

    await expect(service.waitForCompletion(started.executionId)).resolves.toMatchObject({
      status: "completed",
    });
    expect(received).toEqual(["source-1: errors last hour", providerKey ?? defaultProviderKey]);
    await service.destroy();
  });
});
