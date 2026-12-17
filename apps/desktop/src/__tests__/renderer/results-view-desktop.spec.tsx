// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import ResultsPage from "@bitsentry-ce/components/runbook/ResultsPage";
import { installRunbookExecutionEvents } from "@bitsentry-ce/components/runbook/executionEvents";
import { RUN_OUTPUT_MAX_VISIBLE_LINES } from "@bitsentry-ce/components/runbook/RunOutputBlock";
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
  it("shows the empty list when this machine has no run history", () => {
    const stop = open("/results");
    expect(screen.getByRole("heading", { level: 1, name: "navigation.navbar.results" })).toBeTruthy();
    expect(screen.getByText("common.results.noRunbookResultsYet")).toBeTruthy();
    expect(screen.queryByRole("searchbox")).toBeNull();
    stop();
  });

  it("lists stored runs and opens one by its result id", () => {
    store(
      [{ id: resultId, executionId, status: "completed", runbookTitle: "Disk check" }],
      {
        [resultId]: execution({
          status: "completed",
          completedAt: "2026-12-01T10:00:05.000Z",
          steps: [{ actionId: "a", order: 0, type: "shell", title: "Read df", status: "completed", output: "ok" }],
        }),
      },
    );
    const stop = open("/results");
    const row = screen.getByText("Disk check").closest("button");
    expect(row?.textContent).toContain(executionId.slice(0, 8));
    expect(screen.getByRole("img", { name: "common.incidentArtifactsRail.stepsComplete" })).toBeTruthy();
    if (row === null) throw new Error("Run row missing");
    fireEvent.click(row);
    expect(screen.getByRole("heading", { level: 1, name: "Disk check" })).toBeTruthy();
    stop();
  });

  it("waits for the run's first snapshot when no steps have arrived yet", () => {
    store([{ id: resultId, status: "queued" }], {});
    const stop = open(`/results?id=${resultId}`);
    expect(screen.getByRole("heading", { level: 1, name: "Disk check" })).toBeTruthy();
    expect(screen.getByText("runbooks.results.waitingForExecutionState")).toBeTruthy();
    expect(screen.getByText("runbooks.results.selectAStepToInspect")).toBeTruthy();
    stop();
  });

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

  it("caps a long step output and keeps its copy button", () => {
    const total = RUN_OUTPUT_MAX_VISIBLE_LINES + 50;
    const output = Array.from({ length: total }, (_, index) => `line ${String(index + 1)}`).join("\n");
    store([{ id: resultId, executionId, status: "completed" }], {
      [resultId]: execution({
        status: "completed",
        completedAt: "2026-12-01T10:00:09.000Z",
        steps: [{ actionId: "a", order: 0, type: "shell", title: "Dump log", status: "completed", output }],
      }),
    });
    const stop = open(`/results?id=${resultId}`);
    expect(document.querySelector("pre")?.textContent?.split("\n")).toHaveLength(RUN_OUTPUT_MAX_VISIBLE_LINES);
    expect(screen.getByText("common.results.showAllLines")).toBeTruthy();
    expect(screen.getByRole("button", { name: "common.results.copyOutput" })).toBeTruthy();
    stop();
  });

  it("offers Cancel while a run is going", () => {
    store([{ id: resultId, executionId, status: "running" }], {
      [resultId]: execution({
        steps: [{ actionId: "a", order: 0, type: "shell", title: "Tail log", status: "running" }],
      }),
    });
    const stop = open(`/results?id=${resultId}`);
    const cancel = screen.getByRole("button", { name: "common.actions.cancel" });
    expect(cancel.hasAttribute("disabled")).toBe(false);
    expect(screen.getByText("runbooks.results.thisStepIsStillProducing")).toBeTruthy();
    stop();
  });
  it("marks each step with its type, named for screen readers and on hover", () => {
    store([{ id: resultId, executionId, status: "completed" }], {
      [resultId]: execution({
        status: "completed",
        completedAt: "2026-12-01T10:00:09.000Z",
        steps: [
          { actionId: "a", order: 0, type: "shell", title: "Read df", status: "completed", output: "ok" },
          { actionId: "b", order: 1, type: "http", title: "Ping health", status: "completed", output: "ok" },
        ],
      }),
    });
    const stop = open(`/results?id=${resultId}`);
    const shell = screen.getByRole("img", { name: "common.incidentArtifactsRail.actionType.shell" });
    expect(shell.getAttribute("title")).toBe("common.incidentArtifactsRail.actionType.shell");
    expect(screen.getByRole("img", { name: "common.incidentArtifactsRail.actionType.http" })).toBeTruthy();
    stop();
  });

  it("keeps the step input and run parameters closed until opened", () => {
    store([{ id: resultId, executionId, status: "completed" }], {
      [resultId]: execution({
        status: "completed",
        completedAt: "2026-12-01T10:00:09.000Z",
        parameterValues: { host: "db-01", path: "/var" },
        steps: [
          {
            actionId: "a",
            order: 0,
            type: "shell",
            title: "Read df",
            status: "completed",
            output: "ok",
            input: { command: "df -h /var" },
          },
        ],
      }),
    });
    const stop = open(`/results?id=${resultId}`);
    const input = screen.getByText("common.results.input").closest("details");
    const parameters = screen.getByText("common.results.executionParameters").closest("details");
    if (input === null || parameters === null) throw new Error("Disclosures missing");
    expect(input.open).toBe(false);
    expect(parameters.open).toBe(false);
    expect(input.textContent).toContain("df -h /var");
    expect(parameters.textContent).toContain("db-01");
    stop();
  });

  it("shows no input or parameters when the run has none", () => {
    store([{ id: resultId, executionId, status: "completed" }], {
      [resultId]: execution({
        status: "completed",
        completedAt: "2026-12-01T10:00:09.000Z",
        parameterValues: {},
        steps: [{ actionId: "a", order: 0, type: "shell", title: "Read df", status: "completed", output: "ok" }],
      }),
    });
    const stop = open(`/results?id=${resultId}`);
    expect(screen.queryByText("common.results.input")).toBeNull();
    expect(screen.queryByText("common.results.executionParameters")).toBeNull();
    stop();
  });
});
