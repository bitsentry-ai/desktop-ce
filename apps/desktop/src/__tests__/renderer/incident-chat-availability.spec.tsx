// @vitest-environment jsdom

import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
import { useIncidentListStore } from "@bitsentry-ce/components/investigation/incidents/incidentListStore";
import { installIncidentSessions } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";
import { installRunbookExecutionEvents } from "@bitsentry-ce/components/runbook/executionEvents";
import { createRunbookServices } from "../helpers/createRunbookServices";
import type { AgentServicePort } from "@bitsentry-ce/components/services/contracts";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import IncidentsPage from "@bitsentry-ce/components/investigation/Incidents";
import * as NavbarModule from "@bitsentry-ce/components/layout/Navbar";
import * as TopBarModule from "@bitsentry-ce/components/layout/TopBar";
import { spyOnTranslation } from "../helpers/spyOnTranslation";
import { spyOnRelativeTime } from "../helpers/spyOnRelativeTime";

spyOnRelativeTime();
spyOnTranslation((key) => key);
vi.spyOn(NavbarModule, "default").mockReturnValue(<></>);
vi.spyOn(TopBarModule, "default").mockReturnValue(<></>);

const incident = {
  id: "incident-1",
  title: "Test incident",
  createdAt: "2026-09-28T00:00:00.000Z",
  prompt: "",
  state: "IDLE" as const,
  archived: false,
};

const provider = {
  openai: {
    hasApiKey: true,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    availableModels: ["gpt-4o-mini"],
    isSelectable: true,
    isPrimary: true,
  },
};

function createStorage() {
  const values = new Map<string, string>();
  return {
    clear: () => values.clear(),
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

function renderIncidents(path: string, agent: Partial<AgentServicePort> = {}) {
  const services = {
    runbooks: createRunbookServices(),
    agent: createAgentServicePort({
      start: vi.fn(async () => ({ sessionId: "session-1" })),
      send: vi.fn(async () => ({ sessionId: "session-1" })),
      cancel: vi.fn(async () => undefined),
      getStatus: vi.fn(async () => null),
      onEvent: vi.fn(() => () => undefined),
      ...agent,
    }),
  };
  const queryClient = new QueryClient();
  stopSessions = installIncidentSessions(services.agent, queryClient);
  stopExecutionEvents = installRunbookExecutionEvents(services.runbooks, queryClient);

  return render(
    <QueryClientProvider client={queryClient}>
      <BitsentryServicesProvider services={services}>
        <TooltipProvider>
          <MemoryRouter initialEntries={[path]}>
            <IncidentsPage />
          </MemoryRouter>
        </TooltipProvider>
      </BitsentryServicesProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  const storage = createStorage();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: storage,
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });
  window.localStorage.clear();
  window.localStorage.setItem(
    "bitsentry_incidents",
    JSON.stringify([incident]),
  );
  Object.defineProperty(window, "bitsentry", {
    configurable: true,
    value: { llm: { getProviders: vi.fn(async () => provider) } },
  });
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

describe("incident chat availability", () => {
  it("requires the incident session installer at startup", () => {
    expect(() => render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <IncidentsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    )).toThrow("installIncidentSessions(agent, queryClient) must run at app startup before IncidentsPage renders");
  });

  it("lets a configured provider start a chat with no saved runbooks", async () => {
    renderIncidents("/incidents?id=incident-1");

    const composer = await screen.findByPlaceholderText(
      "common.incidents.describeTheSecurityIssueTo",
    );
    fireEvent.change(composer, { target: { value: "Start a conversation" } });

    expect(
      (
        screen.getByRole("button", {
          name: "common.incidents.sendMessage",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    expect(
      screen.queryByText("common.incidents.noValidRunbookFound"),
    ).toBeNull();
  });

  it("stops a turn whose message is still being sent, also after a second message failed", async () => {
    let finishStart!: (result: { sessionId: string }) => void;
    const starting = new Promise<{ sessionId: string }>((resolve) => { finishStart = resolve; });
    const cancelled: string[] = [];
    renderIncidents("/incidents?id=incident-1", {
      start: () => starting,
      send: () => Promise.reject(new Error("An agent session is already running for this incident.")),
      cancel: async (sessionId) => { cancelled.push(sessionId); },
    });
    const composer = await screen.findByPlaceholderText("common.incidents.describeTheSecurityIssueTo");
    for (const text of ["Check the disk", "Check the memory"]) {
      fireEvent.change(composer, { target: { value: text } });
      await act(async () => { fireEvent.keyDown(composer, { key: "Enter" }); });
    }
    fireEvent.change(composer, { target: { value: "" } });

    fireEvent.click(screen.getByRole("button", { name: "common.incidents.composer.stopGeneration" }));
    const stopping = screen.getByRole("button", { name: "common.incidents.composer.stopping" }) as HTMLButtonElement;
    expect(stopping.disabled).toBe(true);
    await act(async () => { finishStart({ sessionId: "session-1" }); });

    expect(cancelled).toEqual(["session-1"]);
    expect(screen.queryByRole("button", { name: "common.incidents.composer.stopping" })).toBeNull();
  });

  it("keeps the composer blocked when no provider is configured", async () => {
    const desktopWindow = window as typeof window & {
      bitsentry?: {
        llm?: { getProviders: () => Promise<Record<string, never>> };
      };
    };
    desktopWindow.bitsentry!.llm!.getProviders = vi.fn(async () => ({}));
    renderIncidents("/incidents?id=incident-1");

    expect(await screen.findByText("common.incidents.addAnApiKeyIn")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "common.incidents.sendMessage" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "common.incidents.openSettings" }),
    ).toBeTruthy();
  });

  it("keeps archived incidents locked and offers the unarchive control", async () => {
    window.localStorage.setItem(
      "bitsentry_incidents",
      JSON.stringify([{ ...incident, archived: true }]),
    );
    renderIncidents("/incidents?view=history&id=incident-1");

    expect(
      (
        (await screen.findByRole("button", {
          name: "common.incidents.unarchiveIncident",
        })) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    expect(
      (
        screen.getByRole("button", {
          name: "Test incident",
        }) as HTMLButtonElement
      ).getAttribute("title"),
    ).toBe("common.incidents.archivedIncidentsAreReadOnly");
    expect(
      screen.queryByPlaceholderText(
        "common.incidents.describeTheSecurityIssueTo",
      ),
    ).toBeNull();
  });

  it("keeps an incident that was added while the list could not load", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    useIncidentListStore.setState(useIncidentListStore.getInitialState());
    const list = vi.fn().mockRejectedValueOnce(new Error("database is locked")).mockResolvedValue([{ ...incident, updatedAt: incident.createdAt }]);
    Object.assign(window.bitsentry ?? {}, { incidents: { list, saveThread: vi.fn() } });
    renderIncidents("/incidents");
    const retry = await screen.findByRole("button", { name: "common.actions.tryAgain" });
    act(() => { useIncidentListStore.getState().upsert({ ...incident, id: "new", title: "Opened meanwhile" }); });
    fireEvent.click(retry);
    expect(await screen.findByText("Test incident")).toBeTruthy();
    expect(screen.getByText("Opened meanwhile")).toBeTruthy();
  });
});
