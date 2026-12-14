// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, installI18n, useLocale } from "@bitsentry-ce/i18n";
import ResultsPage from "@bitsentry-ce/components/runbook/ResultsPage";
import { installRunbookExecutionEvents } from "@bitsentry-ce/components/runbook/executionEvents";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { RunbookExecutionRecord } from "@bitsentry-ce/components/services/contracts";
import { createRunbookServices } from "../helpers/createRunbookServices";
import * as NavbarModule from "@bitsentry-ce/components/layout/Navbar";
import * as TopBarModule from "@bitsentry-ce/components/layout/TopBar";

vi.spyOn(NavbarModule, "default").mockReturnValue(<></>);
vi.spyOn(TopBarModule, "default").mockReturnValue(<></>);

const resultId = "33333333-3333-4333-8333-333333333333";
const executionId = "44444444-4444-4444-8444-444444444444";

function truncatedExecution(
  status: RunbookExecutionRecord["status"],
  stepStatus: RunbookExecutionRecord["steps"][number]["status"] = status === "running" ? "running" : "completed",
): RunbookExecutionRecord {
  return {
    executionId,
    runbookId: "runbook-1",
    runbookTitle: "Log tail",
    status,
    startedAt: "2026-10-01T00:00:00.000Z",
    steps: [
      {
        actionId: "step-1",
        order: 1,
        type: "shell",
        title: "Tail logs",
        status: stepStatus,
        output: "tail line",
        metadata: {
          outputTruncated: true,
          maxOutputBytes: 50000,
        },
      },
    ],
  };
}

function storeExecution(executionRecord: RunbookExecutionRecord): void {
  localStorage.setItem(
    "bitsentry_results",
    JSON.stringify([
      {
        id: resultId,
        executionId,
        runbookId: "runbook-1",
        runbookTitle: "Log tail",
        status: executionRecord.status,
        startedAt: executionRecord.startedAt,
      },
    ]),
  );
  localStorage.setItem(
    "bitsentry_result_traces",
    JSON.stringify({ [resultId]: { execution: executionRecord } }),
  );
}

function LocaleSwitcherButton() {
  const { setLocale } = useLocale();
  return (
    <button type="button" onClick={() => { void setLocale("fr-FR"); }}>
      Switch French
    </button>
  );
}

afterEach(async () => {
  cleanup();
  localStorage.clear();
  const state = installI18n({ locale: "en-US", detectLocale: false });
  await state.instance.changeLanguage("en-US");
  state.dispose();
});

describe("ResultsPage shell output truncation notice", () => {
  it("shows accurate running, completed, and failed notices and localizes them with formatted counts", async () => {
    const running = truncatedExecution("running", "running");
    storeExecution(running);
    let publish: Parameters<ReturnType<typeof createRunbookServices>["onExecutionEvent"]>[0] | undefined;
    const runbooks = createRunbookServices({
      getExecution: async () => running,
      onExecutionEvent: (callback) => {
        publish = callback;
        return () => undefined;
      },
    });
    const queryClient = new QueryClient();
    const stop = installRunbookExecutionEvents(runbooks, queryClient);
    const localeState = installI18n({ locale: "en-US", detectLocale: false });

    render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider localeState={localeState}>
          <BitsentryServicesProvider services={{ runbooks }}>
            <MemoryRouter initialEntries={[`/results?id=${resultId}`]}>
              <LocaleSwitcherButton />
              <ResultsPage />
            </MemoryRouter>
          </BitsentryServicesProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText(
        "Showing only the most recent 50,000 characters of output while this step is running.",
      ),
    ).toBeTruthy();

    act(() => {
      publish?.({ resultId, executionId, execution: truncatedExecution("failed", "running") });
    });

    await waitFor(() => {
      expect(
        screen.getByText("Showing only the most recent 50,000 characters of output."),
      ).toBeTruthy();
    });

    act(() => {
      publish?.({ resultId, executionId, execution: truncatedExecution("completed", "completed") });
    });

    await waitFor(() => {
      expect(
        screen.getByText("Showing only the most recent 50,000 characters of output."),
      ).toBeTruthy();
    });
    expect(screen.queryByText(/while this step is running/i)).toBeNull();

    await act(async () => {
      screen.getByRole("button", { name: "Switch French" }).click();
    });
    await waitFor(() => {
      const notice = screen.getByText(/derniers caractères de sortie sont affichés/i);
      const normalized = (notice.textContent ?? "").replace(/\s+/g, " ");
      expect(normalized).toBe("Seuls les 50 000 derniers caractères de sortie sont affichés.");
    });

    stop();
    localeState.dispose();
  });
});
