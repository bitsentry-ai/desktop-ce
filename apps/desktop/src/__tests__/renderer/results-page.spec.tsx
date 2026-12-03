// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import ResultsPage from "@bitsentry-ce/components/runbook/ResultsPage";
import { installRunbookExecutionEvents, publishRunbookResultsUpdated } from "@bitsentry-ce/components/runbook/executionEvents";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { RunbookExecutionRecord, RunbooksServicePort } from "@bitsentry-ce/components/services/contracts";
import { createRunbookServices } from "../helpers/createRunbookServices";
import * as NavbarModule from "@bitsentry-ce/components/layout/Navbar";
import * as TopBarModule from "@bitsentry-ce/components/layout/TopBar";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key) => key);
vi.spyOn(NavbarModule, "default").mockReturnValue(<></>);
vi.spyOn(TopBarModule, "default").mockReturnValue(<></>);

const resultId = "11111111-1111-4111-8111-111111111111";
const executionId = "22222222-2222-4222-8222-222222222222";

function execution(status: RunbookExecutionRecord["status"], output: string): RunbookExecutionRecord {
  return {
    executionId,
    runbookId: "runbook-1",
    runbookTitle: "Server check",
    status,
    startedAt: "2026-10-01T00:00:00.000Z",
    steps: [{ actionId: "step-1", order: 1, type: "shell", title: "Check server", status: status === "completed" ? "completed" : "running", output }],
  };
}

function store(executionRecord: RunbookExecutionRecord): void {
  localStorage.setItem("bitsentry_results", JSON.stringify([{ id: resultId, executionId, runbookId: "runbook-1", runbookTitle: "Server check", status: executionRecord.status, startedAt: executionRecord.startedAt }]));
  localStorage.setItem("bitsentry_result_traces", JSON.stringify({ [resultId]: { execution: executionRecord } }));
}

afterEach(cleanup);

describe("ResultsPage live result history", () => {
  it("reloads storage events and prefers live execution events over the initial fetch", async () => {
    const running = execution("running", "initial output");
    store(running);
    let publish: Parameters<RunbooksServicePort["onExecutionEvent"]>[0] | undefined;
    const runbooks = createRunbookServices({
      getExecution: async () => running,
      onExecutionEvent: (callback) => {
        publish = callback;
        return () => undefined;
      },
    });
    const queryClient = new QueryClient();
    const stop = installRunbookExecutionEvents(runbooks, queryClient);
    render(<QueryClientProvider client={queryClient}><BitsentryServicesProvider services={{ runbooks }}><MemoryRouter initialEntries={[`/results?id=${resultId}`]}><ResultsPage /></MemoryRouter></BitsentryServicesProvider></QueryClientProvider>);
    expect((await screen.findAllByText("initial output")).length).toBeGreaterThan(0);

    const completed = execution("completed", "stored completion");
    store(completed);
    act(() => { publishRunbookResultsUpdated(); });
    await waitFor(() => { expect(screen.getAllByText("stored completion").length).toBeGreaterThan(0); });

    act(() => { publish?.({ resultId, executionId, execution: execution("completed", "live completion") }); });
    await waitFor(() => { expect(screen.getAllByText("live completion").length).toBeGreaterThan(0); });
    expect(screen.queryByText("initial output")).toBeNull();
    stop();
  });
});
