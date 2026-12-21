import { describe, expect, it } from "vitest";
import { toResultsRunSummary } from "@bitsentry-ce/components/runbook/toResultsRunSummary";
import type { RunbookExecutionRecord } from "@bitsentry-ce/components/services/contracts";

const stored = {
  id: "result-1",
  executionId: "execution-1",
  runbookId: "runbook-1",
  runbookTitle: "Check disk",
  status: "running" as const,
  startedAt: "2026-12-01T10:00:00.000Z",
};

function execution(
  overrides: Partial<RunbookExecutionRecord> = {},
): RunbookExecutionRecord {
  return {
    executionId: "execution-1",
    runbookId: "runbook-1",
    runbookTitle: "Check disk",
    status: "failed",
    startedAt: "2026-12-01T10:00:00.000Z",
    completedAt: "2026-12-01T10:00:09.000Z",
    completionReason: "step_failed",
    source: "agent",
    steps: [
      { actionId: "a", order: 0, type: "shell", title: "Read df", status: "completed", output: "ok" },
      { actionId: "b", order: 1, type: "shell", title: "Clean tmp", status: "failed", error: "disk full" },
      { actionId: "c", order: 2, type: "shell", title: "Recheck", status: "pending" },
    ],
    ...overrides,
  };
}

describe("toResultsRunSummary", () => {
  it("opens the run by its stored result id and shows its execution id", () => {
    const run = toResultsRunSummary(stored, null);
    expect(run.runId).toBe("result-1");
    expect(run.executionId).toBe("execution-1");
  });

  it("falls back to the result id when the run never got an execution id", () => {
    const run = toResultsRunSummary(
      { ...stored, executionId: undefined, status: "queued" },
      null,
    );
    expect(run.executionId).toBe("result-1");
    expect(run.status).toBe("queued");
  });

  it("keeps the stored status and reports no steps before any snapshot arrives", () => {
    const run = toResultsRunSummary(
      { ...stored, completedAt: "2026-12-01T10:01:00.000Z" },
      null,
    );
    expect(run.status).toBe("running");
    expect(run.completedAt).toBe("2026-12-01T10:01:00.000Z");
    expect(run.stepCount).toBe(0);
    expect(run.completedStepCount).toBe(0);
  });

  it("lets the execution snapshot decide status, finish time and step counts over a stale stored entry", () => {
    const run = toResultsRunSummary(stored, execution({ idleTimeoutMinutes: 15 }));
    expect(run.status).toBe("failed");
    expect(run.completedAt).toBe("2026-12-01T10:00:09.000Z");
    expect(run.completionReason).toBe("step_failed");
    expect(run.stepCount).toBe(3);
    expect(run.completedStepCount).toBe(1);
    expect(run.idleTimeoutMinutes).toBe(15);
  });

  it("clears a stored finish time when the snapshot says the run is still going", () => {
    const run = toResultsRunSummary(
      { ...stored, status: "completed", completedAt: "2026-12-01T10:01:00.000Z" },
      execution({ status: "running", completedAt: undefined, steps: [] }),
    );
    expect(run.status).toBe("running");
    expect(run.completedAt).toBeUndefined();
    expect(run.stepCount).toBe(0);
  });

  it("keeps the runbook title and start time from the stored entry", () => {
    const run = toResultsRunSummary(
      stored,
      execution({ runbookTitle: "Renamed later", startedAt: "2026-12-01T10:00:05.000Z" }),
    );
    expect(run.runbookTitle).toBe("Check disk");
    expect(run.startedAt).toBe("2026-12-01T10:00:00.000Z");
  });
});
