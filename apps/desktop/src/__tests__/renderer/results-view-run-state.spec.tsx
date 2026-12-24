// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import ResultsPage from "@bitsentry-ce/components/runbook/ResultsPage";
import { installRunbookExecutionEvents } from "@bitsentry-ce/components/runbook/executionEvents";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type {
  RunbookExecutionRecord,
  RunbooksServicePort,
} from "@bitsentry-ce/components/services/contracts";
import { createRunbookServices } from "../helpers/createRunbookServices";
import * as NavbarModule from "@bitsentry-ce/components/layout/Navbar";
import { SidebarRow } from "@bitsentry-ce/components/layout/SidebarRows";
import * as TopBarModule from "@bitsentry-ce/components/layout/TopBar";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key, options) => {
  if (options === undefined) return key;
  return `${key} ${JSON.stringify(options)}`;
});
vi.spyOn(NavbarModule, "default").mockReturnValue(<></>);
vi.spyOn(TopBarModule, "default").mockReturnValue(<></>);

const resultId = "55555555-5555-4555-8555-555555555555";
const executionId = "66666666-6666-4666-8666-666666666666";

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

function store(status: string, trace: RunbookExecutionRecord | null): void {
  localStorage.setItem(
    "bitsentry_results",
    JSON.stringify([
      {
        id: resultId,
        executionId,
        runbookId: "runbook-1",
        runbookTitle: "Disk check",
        startedAt: "2026-12-01T10:00:00.000Z",
        status,
      },
    ]),
  );
  const traces = trace === null ? {} : { [resultId]: { execution: trace } };
  localStorage.setItem("bitsentry_result_traces", JSON.stringify(traces));
}

function open(entry: string, overrides: Partial<RunbooksServicePort> = {}) {
  const runbooks = createRunbookServices({
    onExecutionEvent: () => () => undefined,
    ...overrides,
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

function stepNumbers(): string[] {
  return Array.from(document.querySelectorAll("button[aria-pressed] span:first-child"))
    .map((span) => span.textContent ?? "")
    .filter((text) => text.endsWith("·"))
    .map((text) => text.trim());
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Results run state", () => {
  it("numbers Desktop's 1-based steps by their place in the run", () => {
    store("completed", execution({
      status: "completed",
      completedAt: "2026-12-01T10:00:05.000Z",
      steps: [
        { actionId: "a", order: 1, type: "shell", title: "Read df", status: "completed" },
        { actionId: "b", order: 2, type: "shell", title: "Clean tmp", status: "completed" },
        { actionId: "c", order: 3, type: "shell", title: "", status: "completed" },
      ],
    }));
    const stop = open(`/results?id=${resultId}`);
    expect(stepNumbers()).toEqual(["1 ·", "2 ·", "3 ·"]);
    expect(screen.getAllByText('common.incidentArtifactsRail.stepNumber {"order":3}').length).toBeGreaterThan(0);
    const selected = document.querySelector('button[aria-pressed="true"] span')?.textContent?.replace(" ·", "");
    expect(screen.getByText(`· ${String(selected)}/3`)).toBeTruthy();
    stop();
  });

  it("numbers the Dashboard's 0-based steps the same way", () => {
    store("completed", execution({
      status: "completed",
      completedAt: "2026-12-01T10:00:05.000Z",
      steps: [
        { actionId: "a", order: 0, type: "shell", title: "", status: "completed" },
        { actionId: "b", order: 1, type: "shell", title: "Clean tmp", status: "completed" },
      ],
    }));
    const stop = open(`/results?id=${resultId}`);
    expect(stepNumbers()).toEqual(["1 ·", "2 ·"]);
    expect(screen.getAllByText('common.incidentArtifactsRail.stepNumber {"order":1}').length).toBeGreaterThan(0);
    stop();
  });

  it("shows the fetched run's status when this window holds no trace of it", async () => {
    store("running", null);
    const stop = open(`/results?id=${resultId}`, {
      getExecution: async () =>
        execution({
          status: "completed",
          completedAt: "2026-12-01T10:00:07.000Z",
          steps: [{ actionId: "a", order: 1, type: "shell", title: "Read df", status: "completed", output: "ok" }],
        }),
    });
    expect(await screen.findByText("ok")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "common.actions.cancel" })).toBeNull();
    expect(screen.queryByText("common.results.statusRunning")).toBeNull();
    expect(screen.getByText(/common\.results\.outcomeCompleted /)).toBeTruthy();
    stop();
  });

  it("says a run was cancelled for inactivity when the idle timeout stopped it", () => {
    store("cancelled", execution({
      status: "cancelled",
      completedAt: "2026-12-01T10:15:00.000Z",
      completionReason: "idle_timeout",
      idleTimeoutMinutes: 15,
      steps: [{ actionId: "a", order: 1, type: "shell", title: "Tail log", status: "cancelled" }],
    }));
    const stop = open(`/results?id=${resultId}`);
    expect(screen.getByText('common.results.outcomeCancelledIdle {"count":15}')).toBeTruthy();
    stop();
  });

  it("keeps the plain cancelled text when the idle minutes are unknown", () => {
    store("cancelled", execution({
      status: "cancelled",
      completionReason: "idle_timeout",
      steps: [{ actionId: "a", order: 1, type: "shell", title: "Tail log", status: "cancelled" }],
    }));
    const stop = open(`/results?id=${resultId}`);
    expect(screen.getByText('common.results.outcomeCancelled {"completed":0,"count":1}')).toBeTruthy();
    stop();
  });

  it("marks the hidden characters of a run that waits for approval and copies the stored output", () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    const input = { command: "ls\u200B /tmp", "ho\u200Bst": "web-01", "ho\u202Est": "web-02" };
    store("awaiting_approval", execution({
      status: "awaiting_approval",
      parameterValues: { service: "ngi\u200Bnx" },
      steps: [
        {
          actionId: "a\u200B",
          order: 1,
          type: "shell",
          title: "Restart \u202Etsoh tset",
          status: "awaiting_approval",
          input,
          error: "Refused\u202E here",
          output: "Host\u200B ready",
          structuredOutput: { note: "Safe\u202E value" },
        },
        { actionId: "b", order: 2, type: "shell", title: "Decode", status: "pending", output: String.raw`{"note":"Esc\u202Eaped"}` },
      ],
    }));
    const stop = open(`/results?id=${resultId}`);

    const step = screen.getByTitle("Restart \uFFFDtsoh tset");
    expect(step.getAttribute("aria-pressed")).toBe("true");
    for (const text of ["Refused\uFFFD here", "Host\uFFFD ready", "Safe\uFFFD value", "ls\uFFFD /tmp", "web-01", "web-02", "ngi\uFFFDnx"]) {
      expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    }
    for (const button of screen.getAllByRole("button", { name: "common.results.copyOutput" })) fireEvent.click(button);
    expect(writeText).toHaveBeenCalledWith("Host\u200B ready");
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(input, null, 2));

    fireEvent.click(screen.getByTitle("Decode"));
    expect(screen.getByText("Esc\uFFFDaped")).toBeTruthy();
    for (const hidden of ["\u200B", "\u202E"]) expect(document.body.innerHTML).not.toContain(hidden);
    stop();
  });

  it("marks the hidden characters of a title and a message preview in the sidebar", () => {
    render(<MemoryRouter><SidebarRow to="/results" title={"Clear \u202Eehcac"} meta={"Done\u202E now"} active={false} /></MemoryRouter>);
    expect(screen.getByTitle("Clear \uFFFDehcac").textContent).toBe("Clear \uFFFDehcacDone\uFFFD now");
  });

  it("opens a run whose trigger has no name", () => {
    store("completed", execution({ status: "completed", triggerContext: { entrypoint: "runbooks", sourceType: "runbook_trigger" } }));
    const stop = open(`/results?id=${resultId}`);
    expect(screen.getByText(/^runbooks\.triggers\.startedBy/)).toBeTruthy();
    stop();
  });

  it("marks the hidden characters of a failed cancel", async () => {
    store("running", execution({}));
    const stop = open(`/results?id=${resultId}`, { cancelExecution: () => Promise.reject(new Error("Refused\u202E here")) });
    fireEvent.click(screen.getByRole("button", { name: "common.actions.cancel" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Refused\uFFFD here");
    stop();
  });

  it("keeps table rows, columns and list items apart when only a hidden character differs", () => {
    const rows = [
      { name: "web\u200B", "ho\u200Bst": "a", "ho\u202Est": "c" },
      { name: "web\u202E", "ho\u200Bst": "b", "ho\u202Est": "d" },
    ];
    const items = [{ note: "one\u200B" }, { note: "one\u202E" }];
    store("completed", execution({
      status: "completed",
      steps: [
        { actionId: "a", order: 1, type: "shell", title: "Table", status: "completed", output: JSON.stringify(rows) },
        { actionId: "b", order: 2, type: "shell", title: "List", status: "completed", output: JSON.stringify({ items: [...items, "end"] }) },
      ],
    }));
    const stop = open(`/results?id=${resultId}`);

    fireEvent.click(screen.getByTitle("Table"));
    expect(screen.getAllByRole("columnheader").map((cell) => cell.title)).toEqual(["name", "ho\uFFFDst", "ho\uFFFDst\uFFFD"]);
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["web\uFFFD", "a", "c", "web\uFFFD", "b", "d"]);
    fireEvent.click(screen.getByTitle("List"));
    expect(within(screen.getByRole("list")).getAllByText("one\uFFFD")).toHaveLength(2);
    expect(screen.queryByText("\u00D72")).toBeNull();
    stop();
  });

  it("marks hidden characters that Markdown output writes as entities, and keeps emoji", () => {
    const output = [
      "# Report&#x202E; done &#x26A0;&#xFE0F; \u{1F469}&zwj;\u{1F4BB}",
      "",
      'See [web&rlm;-01](https://example.test "Open&#x202E; it") and ![chart&zwj;](https://example.test/a.png) <b title="\u202E">',
      "",
      "| host | empty&#x202E; |",
      "| --- | --- |",
      "| a&zwj; | |",
      "| a&rlm; | |",
      "| b | |",
    ].join("\n");
    store("completed", execution({ status: "completed", steps: [{ actionId: "a", order: 1, type: "shell", title: "Report", status: "completed", output }] }));
    const stop = open(`/results?id=${resultId}`);

    expect(screen.getByRole("heading", { name: "Report\uFFFD done \u26A0\uFE0F \u{1F469}\u200D\u{1F4BB}" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "web\uFFFD-01" }).title).toBe("Open\uFFFD it");
    expect(screen.getByText(/chart\uFFFD <b title="\uFFFD">/)).toBeTruthy();
    expect(screen.getAllByText("a\uFFFD")).toHaveLength(2);
    expect(screen.getByTitle("empty\uFFFD")).toBeTruthy();
    for (const hidden of ["\u202E", "\u200F"]) expect(document.body.innerHTML).not.toContain(hidden);
    stop();
  });

  it("lists a runbook's runs when the link carries an empty run id", () => {
    store("completed", null);
    const stop = open("/results?runbook=runbook-1&id=");
    expect(screen.getByRole("heading", { level: 1, name: "runbooks.results.resultsFor Disk check" })).toBeTruthy();
    expect(screen.queryByText("runbooks.results.selectAResultOrRun")).toBeNull();
    stop();
  });
});
