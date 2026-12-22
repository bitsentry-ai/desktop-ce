// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import ResultsPage from "@bitsentry-ce/components/runbook/ResultsPage";
import { installRunbookExecutionEvents } from "@bitsentry-ce/components/runbook/executionEvents";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { RunbookExecutionRecord } from "@bitsentry-ce/components/services/contracts";
import { createRunbookServices } from "../helpers/createRunbookServices";
import * as NavbarModule from "@bitsentry-ce/components/layout/Navbar";
import * as TopBarModule from "@bitsentry-ce/components/layout/TopBar";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key) => key);
vi.spyOn(NavbarModule, "default").mockReturnValue(<></>);
vi.spyOn(TopBarModule, "default").mockReturnValue(<></>);

const resultId = "33333333-3333-4333-8333-333333333333";
const executionId = "44444444-4444-4444-8444-444444444444";

function execution(overrides: Partial<RunbookExecutionRecord>): RunbookExecutionRecord {
  return {
    executionId,
    runbookId: "runbook-1",
    runbookTitle: "Disk check",
    status: "running",
    startedAt: "2026-12-01T10:00:00.000Z",
    steps: [],
    ...overrides,
  };
}

function store(
  results: { id: string; executionId?: string; status: string; runbookTitle?: string }[],
  traces: Record<string, RunbookExecutionRecord>,
): void {
  localStorage.setItem(
    "bitsentry_results",
    JSON.stringify(
      results.map((result) => ({
        runbookId: "runbook-1",
        runbookTitle: "Disk check",
        startedAt: "2026-12-01T10:00:00.000Z",
        ...result,
      })),
    ),
  );
  localStorage.setItem(
    "bitsentry_result_traces",
    JSON.stringify(
      Object.fromEntries(Object.entries(traces).map(([id, trace]) => [id, { execution: trace }])),
    ),
  );
}

function open(entry: string) {
  const runbooks = createRunbookServices({
    onExecutionEvent: () => () => undefined,
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const stop = installRunbookExecutionEvents(runbooks, queryClient);
  render(
    <QueryClientProvider client={queryClient}>
      <BitsentryServicesProvider services={{ runbooks }}>
        <MemoryRouter initialEntries={[entry]}>
          <ResultsPage />
        </MemoryRouter>
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  );
  return stop;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("Desktop Results on the shared view", () => {
  it("opens a failed run on the failed step and shows its error", () => {
    store([{ id: resultId, executionId, status: "running" }], {
      [resultId]: execution({
        status: "failed",
        completedAt: "2026-12-01T10:00:09.000Z",
        steps: [
          { actionId: "a", order: 0, type: "shell", title: "Read df", status: "completed", output: "ok" },
          { actionId: "b", order: 1, type: "shell", title: "Clean tmp", status: "failed", error: "No space left on device" },
          { actionId: "c", order: 2, type: "shell", title: "Recheck", status: "pending" },
        ],
      }),
    });
    const stop = open(`/results?id=${resultId}`);
    expect(screen.getByTitle("Clean tmp").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTitle("Read df").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getAllByText("No space left on device")).toHaveLength(2);
    expect(screen.getAllByText("common.results.statusFailed").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "common.actions.cancel" })).toBeNull();
    stop();
  });
});
