// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IntegrationResource } from "@bitsentry-ce/core/features/plugins";
import type { JsonInputObject } from "@bitsentry-ce/core/shared/json";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { AgentServicePort, PluginsServicePort, RunbooksServicePort } from "@bitsentry-ce/components/services/contracts";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
import { installIncidentSessions, useIncidentSessionStore } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";
import { installRunbookExecutionEvents } from "@bitsentry-ce/components/runbook/executionEvents";
import IncidentsPage from "@bitsentry-ce/components/investigation/Incidents";
import * as NavbarModule from "@bitsentry-ce/components/layout/Navbar";
import * as TopBarModule from "@bitsentry-ce/components/layout/TopBar";
import { createRunbookServices } from "../helpers/createRunbookServices";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import { spyOnTranslation } from "../helpers/spyOnTranslation";
import { spyOnRelativeTime } from "../helpers/spyOnRelativeTime";

spyOnRelativeTime();
spyOnTranslation((key) => key);
vi.spyOn(NavbarModule, "default").mockReturnValue(<></>);
vi.spyOn(TopBarModule, "default").mockReturnValue(<></>);

const INCIDENT_ID = "incident-1";

const linkedTicket: IntegrationResource = {
  threadId: INCIDENT_ID,
  connectionId: "11111111-1111-4111-8111-111111111111",
  connectionName: "Itop Bitsentry",
  resourceType: "ticket",
  externalId: "3",
  url: "https://itop.example/pages/UI.php?operation=details&class=UserRequest&id=3",
  title: "Logon Failure - Unknown user or bad password",
  state: { ref: "R-000003", status: "resolved", className: "UserRequest" },
  observedAt: "2026-09-30T09:00:00.000Z",
};

const notUsed = () => Promise.reject(new Error("The incident page does not call this plugin method"));

const plugins: PluginsServicePort = {
  listResources: vi.fn(async () => [linkedTicket]),
  list: notUsed,
  get: notUsed,
  listAvailable: notUsed,
  installFromIndex: notUsed,
  installFromArtifact: notUsed,
  getStoredAuth: notUsed,
  updateStoredAuth: notUsed,
  clearStoredAuth: notUsed,
  execute: notUsed,
};

function createStorage() {
  const values = new Map<string, string>();
  return {
    clear: () => { values.clear(); },
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

let stopSessions: (() => void) | undefined;
let stopExecutionEvents: (() => void) | undefined;

function renderIncident(agent: Partial<AgentServicePort> = {}, runbooks: Partial<RunbooksServicePort> = {}) {
  const services = {
    runbooks: createRunbookServices(runbooks),
    agent: createAgentServicePort({
      getStatus: vi.fn(async () => null),
      onEvent: vi.fn(() => () => undefined),
      ...agent,
    }),
    plugins,
  };
  const queryClient = new QueryClient();
  stopSessions = installIncidentSessions(services.agent, queryClient);
  stopExecutionEvents = installRunbookExecutionEvents(services.runbooks, queryClient);
  return render(
    <QueryClientProvider client={queryClient}>
      <BitsentryServicesProvider services={services}>
        <TooltipProvider>
          <MemoryRouter initialEntries={[`/incidents?id=${INCIDENT_ID}`]}>
            <IncidentsPage />
          </MemoryRouter>
        </TooltipProvider>
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  );
}

const chatColumn = () => screen.getByTestId("incident-chat-column");
const panel = (label: string) => screen.getByLabelText(label, { selector: "aside" });
const isOpen = (label: string) => {
  const mounted = panel(label);
  const reachable = screen.queryByRole("complementary", { name: label }) === mounted;
  expect(mounted.getAttribute("aria-hidden")).toBe(reachable ? "false" : "true");
  return reachable;
};
const ARTIFACTS = "incidents.artifactsPanel.title";
const INTEGRATIONS = "incidents.integrationRail.title";
const artifactsButton = () => screen.findByRole("button", { name: /incidents\.artifactsPanel\.title/ });
const sourcesButton = () => screen.findByRole("button", { name: /incidents\.integrationRail\.sources/ });

beforeEach(() => {
  const storage = createStorage();
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  storage.setItem("bitsentry_incidents", JSON.stringify([{
    id: INCIDENT_ID, title: "Test incident", createdAt: "2026-09-28T00:00:00.000Z", prompt: "", state: "IDLE", archived: false,
  }]));
  storage.setItem("bitsentry_results", JSON.stringify([{
    id: "result-1", incidentThreadId: INCIDENT_ID, runbookId: "runbook-1", runbookTitle: "Check backend logs", status: "completed",
    startedAt: "2026-09-28T01:00:00.000Z", completedAt: "2026-09-28T01:00:00.000Z",
  }]));
  Object.defineProperty(window, "bitsentry", { configurable: true, value: { llm: { getProviders: vi.fn(async () => ({})) } } });
});

afterEach(() => {
  cleanup();
  stopSessions?.();
  stopExecutionEvents?.();
  stopExecutionEvents = undefined;
  window.localStorage.clear();
  Reflect.deleteProperty(window, "bitsentry");
  vi.clearAllMocks();
});

describe("the side panels of a Desktop incident", () => {
  it("float over the chat, so opening Artifacts leaves the chat its full width and makes it inert", async () => {
    renderIncident();
    const button = await artifactsButton();
    const closedWidth = chatColumn().className;
    expect(isOpen(ARTIFACTS)).toBe(false);

    fireEvent.click(button);

    expect(isOpen(ARTIFACTS)).toBe(true);
    expect(chatColumn().className).toBe(closedWidth);
    expect(chatColumn().closest("[inert]")).not.toBeNull();

    act(() => { fireEvent.keyDown(panel(ARTIFACTS), { key: "Escape" }); });
    expect(isOpen(ARTIFACTS)).toBe(false);
    expect(chatColumn().closest("[inert]")).toBeNull();
  });

  it("name the panel Artifacts after its button, as on the Dashboard, with no filters for its one kind of item", async () => {
    renderIncident();
    const button = await artifactsButton();
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);

    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(isOpen(ARTIFACTS)).toBe(true);
    expect(screen.queryByRole("group", { name: "incidents.artifactsPanel.filters" })).toBeNull();
  });

  it("close the open panel on Escape after focus left it", async () => {
    renderIncident();
    fireEvent.click(await artifactsButton());
    expect(isOpen(ARTIFACTS)).toBe(true);

    panel(ARTIFACTS).blur();
    act(() => { fireEvent.keyDown(document.body, { key: "Escape" }); });

    expect(isOpen(ARTIFACTS)).toBe(false);
  });

  it("show one panel at a time: opening one closes the other", async () => {
    renderIncident();
    const sources = await sourcesButton();
    const results = await artifactsButton();

    fireEvent.click(sources);
    expect(isOpen(INTEGRATIONS)).toBe(true);
    expect(isOpen(ARTIFACTS)).toBe(false);

    fireEvent.click(results);
    expect(isOpen(ARTIFACTS)).toBe(true);
    expect(isOpen(INTEGRATIONS)).toBe(false);

    fireEvent.click(sources);
    expect(isOpen(INTEGRATIONS)).toBe(true);
    expect(isOpen(ARTIFACTS)).toBe(false);
  });
});

describe("what an incident waits for", () => {
  function openWithReply(outputs: JsonInputObject[], agent: Partial<AgentServicePort>, runbooks?: Partial<RunbooksServicePort>) {
    const reply: ChatMessage = {
      id: "m1", kind: "agent", iterations: [], activeIterationId: null, finalText: "It waits for you.", status: "done",
      toolCalls: outputs.map((output, index) => ({ toolCallId: `call-${String(index)}`, toolName: "execute_runbook", state: "done", output: JSON.stringify(output, null, 2) })),
    };
    renderIncident(agent, runbooks);
    act(() => { useIncidentSessionStore.setState({ messagesMap: { [INCIDENT_ID]: [reply] } }); });
  }

  it("shows the saved steps and the values of each run and starts only the approved one", async () => {
    const decideRunbookRun = vi.fn(async () => undefined);
    const request = { status: "waiting_for_approval", runbookId: "rb-1", runbookTitle: "Restart Nginx", revisionNumber: 3 };
    openWithReply([
      { ...request, approvalId: "approval-1", parameterValues: { service: "web-1" } },
      { ...request, approvalId: "approval-2", parameterValues: { service: "web-2" } },
      { status: "completed", parameterValues: { approvalId: "waiting_for_approval" } },
    ], { decideRunbookRun }, {
      get: async () => ({ id: "rb-1", title: "Restart Nginx", description: "", revisionNumber: 3, createdAt: "", updatedAt: "", actions: [{ id: "step-1", type: "shell", title: "Restart the service", command: "systemctl restart {{service}}" }] }),
    });

    await vi.waitFor(() => { expect(screen.getAllByText("systemctl restart {{service}}")).toHaveLength(2); });
    const [, second] = screen.getAllByRole("region", { name: "incidents.runApproval.title" });
    expect(second.textContent).toContain("service = web-2");
    expect(decideRunbookRun).not.toHaveBeenCalled();
    fireEvent.click(within(second).getByRole("button", { name: "incidents.runApproval.approve" }));
    await vi.waitFor(() => { expect(decideRunbookRun).toHaveBeenCalledExactlyOnceWith({ approvalId: "approval-2", approved: true }); });
  });
});
