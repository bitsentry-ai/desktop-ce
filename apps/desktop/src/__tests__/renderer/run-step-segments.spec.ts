import { describe, expect, it } from "vitest";
import { runStepSegments } from "@bitsentry-ce/components/runbook/results/run-step-segments";

describe("the step meter of a run row", () => {
  it("draws one finished segment per step of a run that passed", () => {
    expect(runStepSegments("completed", 3, 3)).toEqual([
      "done",
      "done",
      "done",
    ]);
  });

  it("marks the step a failed run stopped on, and leaves the rest unreached", () => {
    expect(runStepSegments("failed", 4, 1)).toEqual([
      "done",
      "failed",
      "rest",
      "rest",
    ]);
    expect(runStepSegments("claim_expired", 2, 0)).toEqual(["failed", "rest"]);
  });

  it("marks the step a run is on while it runs or waits for approval", () => {
    expect(runStepSegments("running", 3, 1)).toEqual([
      "done",
      "running",
      "rest",
    ]);
    expect(runStepSegments("awaiting_approval", 3, 2)).toEqual([
      "done",
      "done",
      "waiting",
    ]);
  });

  it("leaves the steps of a cancelled or not yet started run unreached", () => {
    expect(runStepSegments("cancelled", 3, 1)).toEqual([
      "done",
      "rest",
      "rest",
    ]);
    expect(runStepSegments("queued", 2, 0)).toEqual(["rest", "rest"]);
  });

  it("draws ten segments for a longer run and never shows it as finished or empty when it is not", () => {
    const allButOne = runStepSegments("failed", 40, 39);
    expect(allButOne).toHaveLength(10);
    expect(allButOne.filter((segment) => segment === "done")).toHaveLength(9);
    expect(allButOne[9]).toBe("failed");

    const justStarted = runStepSegments("running", 40, 1);
    expect(justStarted[0]).toBe("done");
    expect(justStarted[1]).toBe("running");

    expect(runStepSegments("completed", 40, 40)).toEqual(
      Array.from({ length: 10 }, () => "done"),
    );
  });

  it("has no meter for a run with no steps, and never counts more finished steps than there are", () => {
    expect(runStepSegments("completed", 0, 0)).toEqual([]);
    expect(runStepSegments("completed", Number.NaN, 2)).toEqual([]);
    expect(runStepSegments("completed", 2, 5)).toEqual(["done", "done"]);
    expect(runStepSegments("failed", 2, -1)).toEqual(["failed", "rest"]);
  });
});
