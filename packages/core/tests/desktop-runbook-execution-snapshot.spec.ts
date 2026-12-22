import { describe, expect, it, vi } from "vitest";
import {
  createExecutionBoundarySnapshot,
  type CachedRedactedExecutionStep,
} from "../src/features/runbooks/execution/snapshot";
import { SecureRedactor } from "../src/features/runbooks/redactor";

import {
  type LocalAiExecutionResult,
  type LocalAiStreamDelta,
  RunbookExecutionService,
} from "../src/features/runbooks/desktop-runbook-execution.service";
import type {
  ApplyExecutionSnapshotEventInput,
  ExecutionSnapshotEventOutcome,
  RunbookResultPersistence,
} from "../src/features/runbooks/desktop-runbook-result.store";
import type {
  RunbookExecutionRecord,
  RunbookRecord,
} from "../src/features/runbooks/desktop-runbook.types";

type SnapshotWrite = {
  expectedSnapshotVersion: number;
  status: RunbookExecutionRecord["status"];
};

class FakeResultStore implements RunbookResultPersistence {
  snapshot: RunbookExecutionRecord | null = null;
  writes: SnapshotWrite[] = [];
  completedControls: string[] = [];
  private journal = new Set<string>();
  private writeDelayMs = 0;
  private nextSnapshotVersion: number | null = null;
  private nextTerminalStatus: "failed" | "completed" | null = null;

  delayNextWrite(delayMs: number): void {
    this.writeDelayMs = delayMs;
  }

  advanceSnapshotVersionAfterNextRunningWrite(version: number): void {
    this.nextSnapshotVersion = version;
  }

  finalizeAfterNextRunningWrite(status: "failed" | "completed"): void {
    this.nextTerminalStatus = status;
  }

  async createRunbookResultSession(input: {
    snapshot: RunbookExecutionRecord;
  }): Promise<void> {
    this.snapshot = structuredClone(input.snapshot);
  }

  async saveExecutionSnapshot(
    _resultId: string,
    snapshot: RunbookExecutionRecord,
  ): Promise<void> {
    this.snapshot = structuredClone(snapshot);
  }

  async applyExecutionSnapshotEvent(
    _resultId: string,
    input: ApplyExecutionSnapshotEventInput,
  ): Promise<ExecutionSnapshotEventOutcome> {
    const delay = this.writeDelayMs;
    this.writeDelayMs = 0;
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    if (this.journal.has(input.eventId)) {
      return "duplicate";
    }
    const current = this.snapshot;
    if (
      current === null ||
      current.snapshotVersion !== input.expectedSnapshotVersion ||
      (current.status !== "running" && current.status !== input.snapshot.status)
    ) {
      return "stale";
    }
    this.snapshot = structuredClone(input.snapshot);
    this.journal.add(input.eventId);
    this.writes.push({
      expectedSnapshotVersion: input.expectedSnapshotVersion,
      status: input.snapshot.status,
    });
    if (
      this.snapshot.status === "running" &&
      this.nextSnapshotVersion !== null
    ) {
      this.snapshot.snapshotVersion = this.nextSnapshotVersion;
      this.nextSnapshotVersion = null;
    }
    if (
      this.snapshot.status === "running" &&
      this.nextTerminalStatus !== null
    ) {
      this.snapshot.status = this.nextTerminalStatus;
      this.snapshot.completedAt = "2026-08-03T00:05:00.000Z";
      this.snapshot.completionReason = "app_shutdown";
      this.nextTerminalStatus = null;
    }
    return "accepted";
  }

  async getExecutionSnapshotByExecutionId(): Promise<RunbookExecutionRecord | null> {
    return this.snapshot === null ? null : structuredClone(this.snapshot);
  }

  async getExecutionSnapshotByResultId(): Promise<RunbookExecutionRecord | null> {
    return this.snapshot === null ? null : structuredClone(this.snapshot);
  }

  async getExecutionByRequestKey() {
    return null;
  }

  async getLatestExecutionSnapshotByIncidentThreadId() {
    return null;
  }

  async getLatestExecutionByIncidentThreadId() {
    return null;
  }

  async touchExecutionHeartbeat(): Promise<void> {}

  async requestExecutionCancellation(): Promise<boolean> {
    return false;
  }

  async isExecutionCancellationRequested(): Promise<boolean> {
    return false;
  }

  async completeExecutionControl(executionId: string): Promise<void> {
    this.completedControls.push(executionId);
  }

  async markStaleRunningSessionsFailed(): Promise<number> {
    return 0;
  }
}

type LocalAiExecute = (
  onDelta?: (delta: LocalAiStreamDelta) => void,
) => Promise<LocalAiExecutionResult>;

function createHarness(options?: { execute?: LocalAiExecute; pluginRuntime?: { executeAction: (request: { auth: unknown }) => Promise<object> } }) {
  const store = new FakeResultStore();
  const execute =
    options?.execute ??
    (async (onDelta?: (delta: LocalAiStreamDelta) => void) => {
      onDelta?.({ type: "text", text: "streamed " });
      onDelta?.({ type: "text", text: "answer" });
      return { output: "streamed answer", exitCode: 0 };
    });
  const runbook: RunbookRecord = {
    id: "snapshot-runbook",
    title: "Snapshot runbook",
    description: "Streams a local AI response.",
    revisionNumber: 1,
    actions: [
      {
        id: "streaming-step",
        type: "llm",
        title: "Stream response",
        prompt: "Explain the incident.",
        llmProviderKey: "codex",
      },
    ],
    createdAt: "2026-08-03T00:00:00.000Z",
    updatedAt: "2026-08-03T00:00:00.000Z",
  };
  const service = new RunbookExecutionService(
    { getRunbookOrThrow: async () => runbook } as never,
    {
      loadResolvedGlobals: async () => ({ definitions: [], values: {} }),
      secretVault: {
        openPayload: async (_id: string, value: string) => value.replace("keyring:v1:", "opened-"),
      },
    } as never,
    {} as never,
    {} as never,
    store,
    () => null,
    { edition: "ce" },
    {
      execute: async (_provider, _prompt, _controller, onDelta) =>
        execute(onDelta),
    },
    (options?.pluginRuntime ?? {}) as never,
  );
  return { service, store, runbook };
}

describe("RunbookExecutionService snapshot persistence", () => {
  it("persists ordered snapshots from public streaming execution through completion", async () => {
    const { service, store, runbook } = createHarness();
    const started = await service.start(runbook.id);

    await expect(
      service.waitForCompletion(started.executionId),
    ).resolves.toMatchObject({
      status: "completed",
      steps: [{ status: "completed", output: "streamed answer" }],
    });

    expect(store.snapshot).toMatchObject({
      executionId: started.executionId,
      status: "completed",
    });
    expect(store.writes.map((write) => write.expectedSnapshotVersion)).toEqual(
      store.writes.map((_write, index) => index + 1),
    );
    expect(store.writes.at(-1)?.status).toBe("completed");
    expect(store.completedControls).toEqual([started.executionId]);
    await service.destroy();
  });

  it("serializes a slow streaming write before the terminal snapshot", async () => {
    const { service, store, runbook } = createHarness({
      execute: async (onDelta) => {
        onDelta?.({ type: "text", text: "streamed answer" });
        store.delayNextWrite(200);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { output: "streamed answer", exitCode: 0 };
      },
    });
    const started = await service.start(runbook.id);

    await expect(
      service.waitForCompletion(started.executionId),
    ).resolves.toMatchObject({ status: "completed" });

    expect(store.snapshot).toMatchObject({
      executionId: started.executionId,
      status: "completed",
      steps: [{ status: "completed", output: "streamed answer" }],
    });
    expect(store.writes.map((write) => write.expectedSnapshotVersion)).toEqual(
      store.writes.map((_write, index) => index + 1),
    );
    expect(store.writes.map((write) => write.status).at(-1)).toBe("completed");
    await service.destroy();
  });

  it("resyncs a stale streaming version and retries the terminal snapshot", async () => {
    const { service, store, runbook } = createHarness({
      execute: async (onDelta) => {
        onDelta?.({ type: "text", text: "streamed answer" });
        store.advanceSnapshotVersionAfterNextRunningWrite(9);
        return { output: "streamed answer", exitCode: 0 };
      },
    });
    const started = await service.start(runbook.id);

    await expect(
      service.waitForCompletion(started.executionId),
    ).resolves.toMatchObject({ status: "completed" });

    expect(store.snapshot).toMatchObject({
      executionId: started.executionId,
      snapshotVersion: 10,
      status: "completed",
    });
    expect(
      store.writes.map((write) => write.expectedSnapshotVersion),
    ).toContain(9);
    expect(store.writes.at(-1)?.status).toBe("completed");
    await service.destroy();
  });

  it("leaves an already-finalized persisted run untouched", async () => {
    let executionFinished: (() => void) | undefined;
    const finished = new Promise<void>((resolve) => {
      executionFinished = resolve;
    });
    const { service, store, runbook } = createHarness({
      execute: async (onDelta) => {
        onDelta?.({ type: "text", text: "streamed answer" });
        store.finalizeAfterNextRunningWrite("failed");
        executionFinished?.();
        return { output: "streamed answer", exitCode: 0 };
      },
    });
    const started = await service.start(runbook.id);
    await finished;

    await expect(
      service.waitForCompletion(started.executionId, { timeoutMs: 10 }),
    ).resolves.toMatchObject({ status: "failed" });
    expect(store.snapshot).toMatchObject({
      executionId: started.executionId,
      status: "failed",
      completionReason: "app_shutdown",
    });
    expect(store.writes.at(-1)?.status).toBe("running");
    expect(store.completedControls).toEqual([]);
    await service.destroy();
  });
});

describe("completion subscription races", () => {
  it("rechecks durable state after subscribing so a just-finished run cannot strand the waiter", async () => {
    const { service } = createHarness();
    const running: RunbookExecutionRecord = {
      source: "manual",
      executionId: "racing-execution",
      runbookId: "runbook-1",
      runbookTitle: "Race",
      status: "running",
      startedAt: "2026-09-06T00:00:00.000Z",
      steps: [],
    };
    const completed = { ...running, status: "completed" as const };
    const get = vi
      .spyOn(service, "get")
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(completed);
    const unsubscribe = vi.fn();
    const subscribe = vi
      .spyOn(service, "subscribe")
      .mockReturnValue(unsubscribe);
    try {
      await expect(
        service.waitForCompletion(running.executionId),
      ).resolves.toEqual(completed);
      expect(get).toHaveBeenCalledTimes(2);
      expect(subscribe).toHaveBeenCalledOnce();
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally {
      get.mockRestore();
      subscribe.mockRestore();
      await service.destroy();
    }
  });
});

it("opens a sealed step login for the plugin and keeps it out of the run history", async () => {
  const executeAction = vi.fn(async ({ auth }: { auth: unknown }) => ({
    ok: true, status: 200, data: { echo: auth }, summary: JSON.stringify(auth),
  }));
  const { service, store, runbook } = createHarness({ pluginRuntime: { executeAction } });
  runbook.actions = [{
    id: "query", type: "plugin", title: "Query", pluginId: "postgres", pluginActionId: "query", pluginInput: "{}",
    parameters: [{ id: "port", key: "port", defaultValue: "5432" }],
    pluginAuth: '{"host":"db.example.test","port":${params.port},"password":"keyring:v1:c2VjcmV0"}',
  }];
  const createSession = vi.spyOn(store as RunbookResultPersistence, "createRunbookResultSession");
  const { executionId } = await service.start(runbook.id);
  await expect(service.waitForCompletion(executionId)).resolves.toMatchObject({ status: "completed" });

  expect(executeAction.mock.calls[0][0].auth).toEqual({ host: "db.example.test", port: 5432, password: "opened-c2VjcmV0" });
  expect(JSON.stringify([store.snapshot, createSession.mock.calls])).not.toContain("opened-c2VjcmV0");
  expect(JSON.stringify(createSession.mock.calls[0][0].context)).not.toContain("pluginAuth");
  await service.destroy();
});

it("does not execute another action after observing another owner's terminal state", async () => {
  const execute = vi.fn(async () => ({
    output: "should not execute",
    exitCode: 0,
  }));
  const { service, store, runbook } = createHarness({ execute });
  store.finalizeAfterNextRunningWrite("failed");
  const started = await service.start(runbook.id);
  await expect(
    service.waitForCompletion(started.executionId, { timeoutMs: 100 }),
  ).resolves.toMatchObject({ status: "failed" });
  expect(execute).not.toHaveBeenCalled();
  await service.destroy();
});

it("reuses cached redacted terminal steps and invalidates on in-place or identity mutations", () => {
  const redactor = new SecureRedactor([{ namespace: "params", key: "token", value: "s3cr3t" }]);
  const cache = new Map<number, CachedRedactedExecutionStep>();
  const completedStep = {
    actionId: "a1",
    order: 1,
    type: "shell" as const,
    title: "Step 1",
    status: "completed" as const,
    output: "bearer s3cr3t",
    completedAt: "2026-08-03T00:00:05.000Z",
  };
  const runningStep = {
    actionId: "a2",
    order: 2,
    type: "shell" as const,
    title: "Step 2",
    status: "running" as const,
    output: "chunk s3cr3t",
  };
  const snapshot: RunbookExecutionRecord = {
    executionId: "exec-cache",
    runbookId: "rb-1",
    runbookRevisionNumber: 1,
    runbookTitle: "Cache test",
    source: "manual",
    status: "running",
    startedAt: "2026-08-03T00:00:00.000Z",
    steps: [completedStep, runningStep],
  };

  const first = createExecutionBoundarySnapshot(snapshot, {}, redactor, cache);
  expect(first.steps[0].output).toBe("bearer [secure:token]");
  expect(first.steps[1].output).toBe("chunk [secure:token]");
  expect(Object.isFrozen(first.steps[0])).toBe(true);

  runningStep.output = "chunk 2 s3cr3t";
  const second = createExecutionBoundarySnapshot(snapshot, {}, redactor, cache);
  expect(second.steps[0]).toBe(first.steps[0]);
  expect(second.steps[1].output).toBe("chunk 2 [secure:token]");

  snapshot.steps[0] = { ...completedStep, output: "replaced s3cr3t" };
  const afterReplace = createExecutionBoundarySnapshot(snapshot, {}, redactor, cache);
  expect(afterReplace.steps[0]).not.toBe(first.steps[0]);
  expect(afterReplace.steps[0].output).toBe("replaced [secure:token]");

  const cancelledStep: RunbookExecutionRecord["steps"][number] = {
    actionId: "a3",
    order: 3,
    type: "shell",
    title: "Step 3",
    status: "cancelled",
    output: "partial s3cr3t",
    completedAt: "2026-08-03T00:00:06.000Z",
  };
  snapshot.steps = [cancelledStep];
  const beforeTail = createExecutionBoundarySnapshot(snapshot, {}, redactor, cache);
  expect(beforeTail.steps[0].output).toBe("partial [secure:token]");

  cancelledStep.output = "partial s3cr3t + tail s3cr3t";
  cancelledStep.metadata = { outputTruncated: true };
  const afterTail = createExecutionBoundarySnapshot(snapshot, {}, redactor, cache);
  expect(afterTail.steps[0]).not.toBe(beforeTail.steps[0]);
  expect(afterTail.steps[0].output).toBe("partial [secure:token] + tail [secure:token]");
  expect(afterTail.steps[0].metadata).toEqual({ outputTruncated: true });
  expect(Object.isFrozen(afterTail.steps[0].metadata)).toBe(true);
});
