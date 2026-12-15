// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IntegrationResource } from "@bitsentry-ce/core/features/plugins";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { PluginsServicePort } from "@bitsentry-ce/components/services/contracts";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
import { installIncidentSessions } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";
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

function renderIncident() {
  const services = {
    runbooks: createRunbookServices(),
    agent: createAgentServicePort({
      getStatus: vi.fn(async () => null),
      onEvent: vi.fn(() => () => undefined),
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
const ARTIFACTS = "common.incidents.runbookResults";
const INTEGRATIONS = "incidents.integrationRail.title";
const runbookResultsButton = () => screen.findByRole("button", { name: /common\.incidents\.runbookResults/ });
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
  it("float over the chat, so opening Runbook results leaves the chat its full width and makes it inert", async () => {
    renderIncident();
    const button = await runbookResultsButton();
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

  it("name the Runbook results panel after its button, with no filters for its one kind of item", async () => {
    renderIncident();
    const button = await runbookResultsButton();
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);

    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(isOpen(ARTIFACTS)).toBe(true);
    expect(screen.queryByText("incidents.artifactsPanel.title")).toBeNull();
    expect(screen.queryByRole("group", { name: "incidents.artifactsPanel.filters" })).toBeNull();
  });

  it("close the open panel on Escape after focus left it", async () => {
    renderIncident();
    fireEvent.click(await runbookResultsButton());
    expect(isOpen(ARTIFACTS)).toBe(true);

    panel(ARTIFACTS).blur();
    act(() => { fireEvent.keyDown(document.body, { key: "Escape" }); });

    expect(isOpen(ARTIFACTS)).toBe(false);
  });

  it("show one panel at a time: opening one closes the other", async () => {
    renderIncident();
    const sources = await sourcesButton();
    const results = await runbookResultsButton();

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
