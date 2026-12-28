import { describe, expect, it } from "vitest";

import { createProviderService, makeProviderRunbook } from "./support/runbook-execution-harness";

const REFUSAL =
  "This runbook step uses Cursor, which BitSentry no longer supports. Choose another coding agent for the step and run it again.";

describe("runbook step pinned to the retired Cursor agent", () => {
  it("refuses before the execution is recorded or any earlier step runs", async () => {
    const { service, store, received } = createProviderService(makeProviderRunbook("retired-provider", "cursor"), "codex");

    await expect(service.start("retired-provider")).rejects.toThrow(REFUSAL);

    expect(received).toEqual([]);
    await expect(store.getExecutionSnapshotByResultId("any")).resolves.toBeNull();
    await service.destroy();
  });

  it("fails the step without running anything when the inherited default is Cursor", async () => {
    const { service, received } = createProviderService(makeProviderRunbook("retired-provider", undefined), "cursor");
    const started = await service.start("retired-provider");

    const finished = await service.waitForCompletion(started.executionId);

    expect(finished?.status).toBe("failed");
    expect(finished?.steps[1]?.error).toBe(REFUSAL);
    expect(received).toEqual(["source-1: errors last hour"]);
    await service.destroy();
  });

  it("runs the same step on Antigravity", async () => {
    const { service, received } = createProviderService(makeProviderRunbook("retired-provider", "antigravity"), null);
    const started = await service.start("retired-provider");

    await expect(service.waitForCompletion(started.executionId)).resolves.toMatchObject({
      status: "completed",
    });
    expect(received).toEqual(["source-1: errors last hour", "antigravity"]);
    await service.destroy();
  });
});
