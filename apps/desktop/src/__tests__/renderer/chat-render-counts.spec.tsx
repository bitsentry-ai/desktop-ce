// @vitest-environment jsdom

import React, { createRef, Profiler, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
import type { AgentEventPayload, ChatMessage } from "@bitsentry-ce/components/chat/types";
import type { AgentEvent } from "@bitsentry-ce/components/services/contracts";
import { MarkdownContent } from "@bitsentry-ce/components/markdown";
import IncidentsPage from "@bitsentry-ce/components/investigation/Incidents";
import { useIncidentListStore } from "@bitsentry-ce/components/investigation/incidents/incidentListStore";
import { installIncidentSessions, useIncidentSessionStore } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";
import { installNavbar } from "@bitsentry-ce/components/layout/Navbar";
import { installRunbookExecutionEvents } from "@bitsentry-ce/components/runbook/executionEvents";
import { IncidentMessageList } from "@bitsentry-ce/components/investigation/incidents/IncidentMessageList";
import type { LegendListRef } from "@legendapp/list/react";
import { useLiveMessage } from "@bitsentry-ce/components/investigation/incidents/liveMessageStore";
import type { IncidentThread } from "@bitsentry-ce/components/investigation/incidents/types";
import { spyOnTranslation } from "../helpers/spyOnTranslation";
import { spyOnRelativeTime } from "../helpers/spyOnRelativeTime";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import { createRunbookServices } from "../helpers/createRunbookServices";
import * as NavbarModule from "@bitsentry-ce/components/layout/Navbar";
import * as TopBarModule from "@bitsentry-ce/components/layout/TopBar";

const navbarStub = vi.spyOn(NavbarModule, "default").mockReturnValue(<></>);
vi.spyOn(TopBarModule, "default").mockReturnValue(<></>);

spyOnRelativeTime();
spyOnTranslation((key) => key);

const commits = new Map<string, number>();

/**
 * Counts Profiler commits under `id`, like T3's `counted()` helper. Follow-up commits scheduled from the subtree's own
 * layout effects are counted under `${id}#nested`.
 */
function counted(id: string, child: ReactNode) {
  return (
    <Profiler id={id} onRender={(_id, phase) => {
      const key = phase === "nested-update" ? `${id}#nested` : id;
      commits.set(key, (commits.get(key) ?? 0) + 1);
    }}>
      {child}
    </Profiler>
  );
}

function agentMessage(id: string, text: string): ChatMessage {
  return { id, kind: "agent", iterations: [], activeIterationId: null, toolCalls: [], finalText: text, status: "done" };
}

function conversation(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, index) =>
    index % 2 === 0 ? { id: `m${String(index)}`, kind: "user", text: `question ${String(index)}` } : agentMessage(`m${String(index)}`, `answer ${String(index)}`),
  );
}

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    clear: () => { values.clear(); },
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
}

function incidentRow(id: string, title: string, extra: Partial<IncidentThread> = {}): IncidentThread {
  return { id, title, createdAt: "2026-09-28T00:00:00.000Z", prompt: "", state: "IDLE", lastMessagePreview: null, ...extra };
}

/** The real navbar, which the incidents page specs above replace with a stub. */
async function renderNavbar() {
  navbarStub.mockRestore();
  const { default: Navbar } = await vi.importActual<typeof import("@bitsentry-ce/components/layout/Navbar")>("@bitsentry-ce/components/layout/Navbar");
  const services = {
    runtime: {
      getAuthSession: () => ({ user: { id: 1, email: "qa@example.com", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }, isAuthenticated: true, isLoading: false }),
      logout: vi.fn(),
      navigate: vi.fn(),
      getConnectionStatus: () => true,
    },
    runbooks: createRunbookServices(),
  };
  const queryClient = new QueryClient();
  const navbar = installNavbar(queryClient, services);
  stopNavbar = navbar.dispose;
  navbar.navigate("/incidents", "?id=incident-1");
  render(
    <QueryClientProvider client={queryClient}>
      <BitsentryServicesProvider services={services}>
        <MemoryRouter initialEntries={["/incidents?id=incident-1"]}>
          {counted("navbar", <Navbar />)}
        </MemoryRouter>
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  );
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  commits.clear();
}

function StreamedRow({ msg }: { msg: ChatMessage }) {
  const live = useLiveMessage(msg);
  return <p data-testid="streamed">{live.kind === "agent" ? live.finalText : ""}</p>;
}

/** The incidents page's agent event path, without the rest of the page; its renders count as "streamed-page". */
function StreamedIncident() {
  commits.set("streamed-page", (commits.get("streamed-page") ?? 0) + 1);
  const messagesMap = useIncidentSessionStore((state) => state.messagesMap);
  const last = messagesMap["incident-1"]?.at(-1);
  return last === undefined ? null : <StreamedRow msg={last} />;
}

let stopSessions: (() => void) | undefined;
let stopNavbar: (() => void) | undefined;
let stopExecutionEvents: (() => void) | undefined;

afterEach(() => {
  cleanup();
  stopSessions?.();
  stopNavbar?.();
  stopExecutionEvents?.();
  stopSessions = undefined;
  stopExecutionEvents = undefined;
  commits.clear();
  useIncidentListStore.setState({ incidents: [], loaded: false, loadedFrom: null });
  Reflect.deleteProperty(window, "bitsentry");
});

describe("chat render counts", () => {
  it("keeps the message list still while the user types", async () => {
    const messages = conversation(4);
    const listRef = createRef<LegendListRef>();
    const onAtEndChange = vi.fn();
    function Harness() {
      const [typed, setTyped] = useState("");
      return <>
        <textarea aria-label="draft" value={typed} onChange={(event) => { setTyped(event.target.value); }} />
        {counted("list", <IncidentMessageList
          threadId="incident-1"
          messages={messages}
          providerKey={null}
          listRef={listRef}
          headerClassName="h-6"
          onAtEndChange={onAtEndChange}
        />)}
      </>;
    }
    render(<Harness />);
    await waitFor(() => {
      expect((commits.get("list") ?? 0) + (commits.get("list#nested") ?? 0)).toBeGreaterThan(0);
    });
    commits.clear();

    const composer = screen.getByRole("textbox", { name: "draft" });
    const typed = "disk full on prod-db";
    for (let length = 1; length <= typed.length; length += 1) {
      fireEvent.change(composer, { target: { value: typed.slice(0, length) } });
    }

    expect((composer as HTMLTextAreaElement).value).toBe(typed);
    expect(commits.get("list") ?? 0).toBe(0);
  });

  it("re-renders the navbar only for the incident fields it shows", async () => {
    useIncidentListStore.getState().setAll([incidentRow("incident-1", "Disk alert"), incidentRow("incident-2", "Other alert")]);
    await renderNavbar();
    expect(screen.getByText("Disk alert")).not.toBeNull();

    act(() => { useIncidentListStore.getState().patch("incident-1", { sessionId: "session-1", prompt: "why?" }); });
    expect(commits.get("navbar") ?? 0).toBe(0);

    // The sidebar shows each incident's run state, so a state change renders it once.
    act(() => { useIncidentListStore.getState().patch("incident-1", { state: "RUNNING" }); });
    expect(commits.get("navbar")).toBe(1);
    commits.clear();

    act(() => { useIncidentListStore.getState().patch("incident-1", { title: "Disk full on prod-db" }); });
    expect(commits.get("navbar")).toBe(1);
    expect(screen.getByText("Disk full on prod-db")).not.toBeNull();
  });

  it("leaves the navbar alone while a reply streams and updates the row when the turn settles", async () => {
    const listeners: Array<(payload: AgentEventPayload<AgentEvent>) => void> = [];
    const emit = (payload: AgentEventPayload<AgentEvent>) => { for (const listener of listeners) listener(payload); };
    const agent = createAgentServicePort({ onEvent: (listener) => { listeners.push(listener); return () => undefined; }, getSnapshot: vi.fn(async () => null) });
    stopSessions = installIncidentSessions(agent, new QueryClient());
    useIncidentListStore.getState().setAll([incidentRow("incident-1", "Disk alert", { sessionId: "session-1", state: "RUNNING", lastMessagePreview: "disk full?" })]);
    render(<StreamedIncident />);
    await renderNavbar();

    const user: ChatMessage = { id: "u1", kind: "user", text: "disk full?" };
    const reply = (text: string, status: "streaming" | "done"): ChatMessage => ({ id: "a1", kind: "agent", iterations: [], activeIterationId: null, toolCalls: [], finalText: text, status });
    const snapshot = (sequence: number, threadState: "RUNNING" | "COMPLETED", text: string, event: AgentEvent): AgentEventPayload<AgentEvent> => ({
      sessionId: "session-1",
      kind: "snapshot",
      sequence,
      event,
      snapshot: { sessionId: "session-1", startedAt: "2026-09-28T00:00:00.000Z", runtimeState: threadState, threadState, currentToolCallId: null, messages: [user, reply(text, threadState === "RUNNING" ? "streaming" : "done")] },
    });
    act(() => { emit(snapshot(1, "RUNNING", "", { type: "tool_start", toolName: "check_disk", toolCallId: "tool-1", input: {}, timestamp: "2026-09-28T00:00:00.000Z" })); });
    commits.delete("streamed-page");
    for (let step = 1; step <= 20; step += 1) {
      act(() => {
        emit({ sessionId: "session-1", kind: "message", sequence: 1 + step, messageCount: 2, messageIndex: 1, message: reply(`checking${" disk".repeat(step)}`, "streaming"), threadState: "RUNNING", runtimeState: "RUNNING", currentToolCallId: null });
      });
    }

    expect(screen.getByTestId("streamed").textContent).toBe(`checking${" disk".repeat(20)}`);
    // Streamed text renders only the message's row, not the page above it.
    expect(commits.get("streamed-page") ?? 0).toBe(0);
    expect(commits.get("navbar") ?? 0).toBe(0);
    // The row shows the incident and its live state rather than the streamed text.
    const nav = within(screen.getByRole("navigation"));
    expect(nav.getByText("Disk alert")).not.toBeNull();
    expect(nav.getByRole("img", { name: "navigation.navbar.incidentStatus.working" })).not.toBeNull();

    act(() => { emit(snapshot(22, "COMPLETED", "The disk is full.", { type: "final", response: "The disk is full.", timestamp: "2026-09-28T00:00:01.000Z" })); });
    expect(commits.get("navbar")).toBe(1);
    expect(nav.queryByRole("img", { name: "navigation.navbar.incidentStatus.working" })).toBeNull();
  });

  it("retries the desktop list on the next visit after a failed load", async () => {
    vi.spyOn(NavbarModule, "default").mockReturnValue(<></>);
    vi.spyOn(TopBarModule, "default").mockReturnValue(<></>);
    Object.defineProperty(window, "localStorage", { configurable: true, value: memoryStorage() });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage });
    const list = vi.fn().mockRejectedValueOnce(new Error("database busy")).mockResolvedValue([incidentRow("incident-9", "Main incident")]);
    Object.defineProperty(window, "bitsentry", {
      configurable: true,
      value: { incidents: { list, saveThread: vi.fn(async () => undefined), getThreadMessages: vi.fn(async () => ({ messages: [], before: null })), appendThreadMessages: vi.fn(async () => undefined) } },
    });
    const services = { runbooks: createRunbookServices(), agent: createAgentServicePort({ cancel: vi.fn(), getStatus: vi.fn(async () => null), onEvent: vi.fn(() => () => undefined) }) };
    const queryClient = new QueryClient();
    const page = () => (
      <QueryClientProvider client={queryClient}>
        <BitsentryServicesProvider services={services}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/incidents?view=history"]}>
              <IncidentsPage />
            </MemoryRouter>
          </TooltipProvider>
        </BitsentryServicesProvider>
      </QueryClientProvider>
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    stopExecutionEvents = installRunbookExecutionEvents(services.runbooks, queryClient);
    stopSessions = installIncidentSessions(services.agent, queryClient);
    const first = render(page());
    await waitFor(() => { expect(list).toHaveBeenCalledTimes(1); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    first.unmount();
    stopSessions();
    stopSessions = installIncidentSessions(services.agent, queryClient);

    render(page());

    expect(await screen.findByText("Main incident")).not.toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it("saves a metadata change made while only the navbar is mounted", async () => {
    const saveThread = vi.fn(async () => undefined);
    Object.defineProperty(window, "bitsentry", {
      configurable: true,
      value: { incidents: { list: vi.fn(async () => [incidentRow("incident-1", "Disk alert")]), saveThread } },
    });
    // The navbar reads desktop mode once at import, so load fresh modules after the desktop API exists.
    vi.resetModules();
    const { default: Navbar, installNavbar: installFreshNavbar } = await vi.importActual<typeof import("@bitsentry-ce/components/layout/Navbar")>("@bitsentry-ce/components/layout/Navbar");
    const { BitsentryServicesProvider: Provider } = await import("@bitsentry-ce/components/services/context");
    const { useIncidentListStore: store } = await import("@bitsentry-ce/components/investigation/incidents/incidentListStore");
    const { MemoryRouter: Router } = await import("react-router-dom");
    const services = {
      runtime: {
        getAuthSession: () => ({ user: { id: 1, email: "qa@example.com", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }, isAuthenticated: true, isLoading: false }),
        logout: vi.fn(),
        navigate: vi.fn(),
        getConnectionStatus: () => true,
      },
      runbooks: {},
    } as never;
    const queryClient = new QueryClient();
    const navbar = installFreshNavbar(queryClient, services);
    stopNavbar = navbar.dispose;
    navbar.navigate("/incidents", "");
    render(
      <QueryClientProvider client={queryClient}>
        <Provider services={services}>
          <Router initialEntries={["/incidents"]}>
            <Navbar />
          </Router>
        </Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Disk alert")).not.toBeNull();

    act(() => { store.getState().patch("incident-1", { sessionId: "session-9" }); });

    await waitFor(() => { expect(saveThread).toHaveBeenCalledWith({ id: "incident-1", sessionId: "session-9" }); });
    expect(saveThread).toHaveBeenCalledTimes(1);
  });

  it("keeps a code block mounted when the markdown re-renders", () => {
    const content = "Run this:\n\n```sh\ndf -h\n```";
    const { container, rerender } = render(<MarkdownContent content={content} className="a" />);
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();

    rerender(<MarkdownContent content={content} className="b" />);

    expect(container.querySelector("pre")).toBe(pre);
    expect(pre?.isConnected).toBe(true);
  });
});
