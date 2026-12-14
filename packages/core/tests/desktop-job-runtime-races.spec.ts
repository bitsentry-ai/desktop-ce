import { describe, expect, it, vi } from "vitest";
import {
  DesktopJobRuntime,
  type DesktopJobRuntimeDatabase,
} from "../src/features/jobs/desktop-job-runtime";
import type { DbRow, WhereInput } from '../src/features/desktop/desktop-database-client';

function harness() {
  const row = {
    id: "job-1",
    type: "test",
    status: "queued",
    attempt: 0,
    maxAttempts: 1,
    timeoutMs: 10000,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const rowKeys = [
    "id",
    "type",
    "status",
    "attempt",
    "maxAttempts",
    "timeoutMs",
    "createdAt",
    "updatedAt",
  ] as const;
  type RowKey = (typeof rowKeys)[number];
  const isRowKey = (key: string): key is RowKey =>
    rowKeys.includes(key as RowKey);
  const table = {
    create: async () => row,
    findUnique: async () => ({ ...row }),
    update: async ({ data }: { data: DbRow }) =>
      Object.assign(row, data),
    updateMany: async ({
      where,
      data,
    }: {
      where: WhereInput;
      data: DbRow;
    }) => {
      const matches = Object.entries(where).every(([key, value]) => {
        if (!isRowKey(key)) return false;
        if (value !== null && typeof value === "object" && "in" in value)
          return (value.in as unknown[]).includes(row[key]);
        return row[key] === value;
      });
      if (matches) Object.assign(row, data);
      return { count: matches ? 1 : 0 };
    },
    findMany: async () => [row],
    findFirst: async () => row,
    upsert: async () => row,
  };
  const db: DesktopJobRuntimeDatabase = { jobRun: table, jobSchedule: table };
  const runtime = new DesktopJobRuntime(db, {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    cron: { validate: () => true, schedule: () => ({ stop: () => {} }) },
  });
  const execute = () => runtime["executeJob"]({ ...row });
  return { row, runtime, execute };
}

function settleOnAbort(settle: "resolve" | "reject") {
  const state = { started: false, finished: false };
  const handler = async (_payload: unknown, signal: AbortSignal) => {
    state.started = true;
    await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); });
    await new Promise((resolve) => setTimeout(resolve, 50));
    state.finished = true;
    if (settle === "reject") throw signal.reason;
    return "done";
  };
  return { state, handler };
}

describe("desktop job state races", () => {
  it("does not requeue a job claimed while a retry request was awaiting its read", async () => {
    const { row, runtime } = harness();
    row.status = "failed";
    const retry = runtime.retry("job-1");
    row.status = "running";
    row.attempt = 1;
    await retry;
    expect(row.status).toBe("running");
    expect(row.attempt).toBe(1);
  });

  it("keeps cancellation when a handler ignores abort and returns successfully", async () => {
    const { row, runtime, execute } = harness();
    let finish!: (result: unknown) => void;
    runtime.registerHandler(
      "test",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const running = execute();
    await Promise.resolve();
    await Promise.resolve();
    await runtime.cancel("job-1");
    finish("late success");
    await running;
    expect(row.status).toBe("cancelled");
  });

  it("does not execute the same queued job twice during overlapping ticks", async () => {
    const { row, runtime, execute } = harness();
    let finish!: (result: unknown) => void;
    const handler = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    runtime.registerHandler("test", handler);
    const first = execute();
    const second = execute();
    await Promise.resolve();
    await Promise.resolve();
    expect(handler).toHaveBeenCalledOnce();
    finish("done");
    await Promise.all([first, second]);
    expect(row.status).toBe("completed");
    expect(row.attempt).toBe(1);
  });

  it("stop() waits for a running handler and re-queues it", async () => {
    const { row, runtime, execute } = harness();
    const { state, handler } = settleOnAbort("reject");
    runtime.registerHandler("test", handler);
    void execute();
    await vi.waitFor(() => expect(state.started).toBe(true));
    await runtime.stop();
    expect(state.finished).toBe(true);
    expect(row.status).toBe("queued");
    expect(row.attempt).toBe(0);
  });

  it("a handler that resolves after the shutdown abort is completed, not re-queued", async () => {
    const { row, runtime, execute } = harness();
    const { state, handler } = settleOnAbort("resolve");
    runtime.registerHandler("test", handler);
    void execute();
    await vi.waitFor(() => expect(state.started).toBe(true));
    await runtime.stop();
    expect(row.status).toBe("completed");
    expect(row.attempt).toBe(1);
  });

  it("does not start a job already cancelled by another runtime", async () => {
    const { row, runtime, execute } = harness();
    row.status = "cancelled";
    const handler = vi.fn();
    runtime.registerHandler("test", handler);
    await execute();
    expect(handler).not.toHaveBeenCalled();
    expect(row.status).toBe("cancelled");
  });

  it("does not poll SQLite while idle and wakes immediately when a job is enqueued", async () => {
    vi.useFakeTimers();
    try {
      const findMany = vi.fn(async () => []);
      const findFirst = vi.fn(async () => null);
      const create = vi.fn(async ({ data }: { data: DbRow }) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
      const db: DesktopJobRuntimeDatabase = {
        jobRun: {
          create,
          findUnique: async () => null,
          update: async () => ({}),
          updateMany: async () => ({ count: 0 }),
          findMany,
          findFirst,
        },
        jobSchedule: {
          findMany: async () => [],
          upsert: async () => ({}),
          findUnique: async () => null,
          update: async () => ({}),
        },
      };
      const runtime = new DesktopJobRuntime(db, {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        cron: { validate: () => true, schedule: () => ({ stop: () => {} }) },
      });

      runtime.start();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(findMany).toHaveBeenCalledTimes(1);

      await runtime.enqueue({ type: "test" });
      await vi.advanceTimersByTimeAsync(50);
      expect(findMany).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(findMany).toHaveBeenCalledTimes(2);

      await runtime.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
