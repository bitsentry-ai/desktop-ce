// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IntegrationConnection, IntegrationResource } from "@bitsentry-ce/core/features/plugins";
import { ToolCard } from "@bitsentry-ce/components/chat/ToolCallCard";
import { TurnTimeline } from "@bitsentry-ce/components/chat/TurnTimeline";
import type { ToolCallCard } from "@bitsentry-ce/components/chat/types";
import DataSourcesManager from "@bitsentry-ce/components/integrations/DataSourcesManager";
import { IntegrationConnectionsPanel } from "@bitsentry-ce/components/integrations/IntegrationConnectionsPanel";
import { RunbookLibraryView } from "@bitsentry-ce/components/desktop/runbook/RunbookLibraryView";
import { RunbookEditorHeader } from "@bitsentry-ce/components/desktop/runbook/RunbookEditorHeader";
import IncidentsPage from "@bitsentry-ce/components/investigation/Incidents";
import { IntegrationSourcesView } from "@bitsentry-ce/components/investigation/IntegrationSourcesView";
import { EditableTitle } from "@bitsentry-ce/components/investigation/incidents/EditableTitle";
import { installIncidentSessions } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";
import { useIncidentListStore } from "@bitsentry-ce/components/investigation/incidents/incidentListStore";
import * as NavbarModule from "@bitsentry-ce/components/layout/Navbar";
import { installRunbookExecutionEvents } from "@bitsentry-ce/components/runbook/executionEvents";
import { FetchErrorState } from "@bitsentry-ce/components/runbook/results/ResultsStates";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { BitsentryServicePorts, ErrorSourceRow, PluginDescriptor } from "@bitsentry-ce/components/services/contracts";
import { IntegrationPermissions } from "@bitsentry-ce/components/settings/IntegrationPermissions";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import { createRunbookServices } from "../helpers/createRunbookServices";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key, options) => {
  const { defaultValue, ...values } = options ?? {};
  if (typeof defaultValue === "string") return defaultValue;
  return [key, ...Object.values(values).filter((value) => typeof value === "string")].join(" ");
});

vi.spyOn(NavbarModule, "default").mockReturnValue(<></>);

const CONNECTION_ID = "11111111-1111-4111-8111-111111111111";

const plugin: PluginDescriptor = {
  id: "acme.tickets",
  name: "Ac\u200Bme",
  version: "1.0.0",
  description: "",
  metadata: {
    persistence: {
      configVersion: 1,
      destinationField: "endpoint",
      configFields: [{ key: "endpoint", label: "Ad\u200Bdress", type: "string", required: true }],
      resources: [],
      eventChannels: [],
    },
    dataSource: {
      sourceType: "acme",
      setupFields: [
        { key: "token", label: "To\u200Bken", placeholder: "pa\u202Este", description: "Se\u200Bcret", required: true, control: "text" },
        { key: "region", label: "Region", required: true, control: "select", options: [{ label: "E\u202EU", value: "eu" }] },
      ],
    },
  },
  auth: { fields: [{ key: "key", label: "K\u202Eey", type: "string", required: true, secret: true }] },
  actions: [],
};

function show(ui: ReactNode, services: Partial<BitsentryServicePorts> = {}) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BitsentryServicesProvider services={{ runbooks: createRunbookServices({}), ...services }}>{ui}</BitsentryServicesProvider>
    </QueryClientProvider>,
  );
}

function expectMarked(texts: string[]) {
  for (const text of texts) expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  for (const hidden of ["\u200B", "\u202E"]) expect(document.body.innerHTML).not.toContain(hidden);
}

afterEach(cleanup);

describe("hidden characters outside approval screens", () => {
  it("marks them on a ticket card and links to the stored address", () => {
    const row: IntegrationResource = {
      threadId: "thread-1",
      connectionId: CONNECTION_ID,
      connectionName: "Pro\u200Bd",
      resourceType: "ticket",
      externalId: "4\u200B2",
      url: "https://tickets.example/4\u200B2",
      title: "Disk \u202Elluf",
      state: { className: "Inci\u200Bdent", status: "ne\u202Ew", team: "Op\u200Bs" },
      observedAt: "2026-12-01T10:00:00.000Z",
    };
    const onSelect = vi.fn();
    show(<IntegrationSourcesView threadId="thread-1" rows={[row]} failed={false} disabled={false} onSelect={onSelect} />);

    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toBe(row.url);
    link.removeAttribute("href");
    expectMarked(["Pro\uFFFDd", "Disk \uFFFDlluf", "Inci\uFFFDdent #4\uFFFD2", "ne\uFFFDw", "Op\uFFFDs"]);
    fireEvent.click(screen.getByRole("button", { name: "incidents.integrationResources.useAsSource" }));
    expect(onSelect).toHaveBeenCalledWith(row, true);
  });

  it("marks them in the priority of a ticket without a deadline target", () => {
    const level = { target: null, startedAt: "2026-12-01T10:00:00.000Z", dueAt: null, metAt: null, met: false };
    show(<IntegrationSourcesView threadId="thread-1" rows={[{
      threadId: "thread-1",
      connectionId: CONNECTION_ID,
      connectionName: "Prod",
      resourceType: "ticket",
      externalId: "42",
      url: "https://tickets.example/42",
      title: "Disk full",
      state: { className: "Incident", status: "new", deadlines: { priority: "Hi\u202Egh", l1: level, l2: level } },
      observedAt: "2026-12-01T10:00:00.000Z",
    }]} failed={false} disabled={false} />);

    expect(screen.getAllByText("incidents.integrationResources.deadlines.priority Hi\uFFFDgh")).toHaveLength(3);
    expect(document.body.innerHTML).not.toContain("\u202E");
  });

  it("marks them in action permissions and saves the stored action", async () => {
    const save = vi.fn(() => Promise.reject(new Error("Not\u202E saved")));
    show(<IntegrationPermissions connectionId={CONNECTION_ID} service={{
      canEdit: true,
      list: () => Promise.resolve([{ actionId: "clo\u200Bse", label: "Clo\u202Ese", riskLevel: "write", mode: "restricted", approverUserIds: [], hardDenied: false }]),
      listUsers: () => Promise.resolve([{ id: 7, name: "Pa\u200Bt", email: "pat\u202E@example.com" }]),
      save,
    }} />);
    const details = document.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));

    fireEvent.click(await screen.findByRole("checkbox", { name: "Pa\uFFFDt (pat\uFFFD@example.com)" }));
    fireEvent.click(screen.getByRole("button", { name: "settings.integrationPermissions.save" }));
    expect(await screen.findByText("Not\uFFFD saved")).toBeTruthy();
    expect(save).toHaveBeenCalledWith({ connectionId: CONNECTION_ID, actionId: "clo\u200Bse", mode: "restricted", approverUserIds: [7] });
    expectMarked(["Clo\uFFFDse", "clo\uFFFDse"]);
  });

  it("marks them in the connections list and form", async () => {
    const connection: IntegrationConnection = {
      id: "conn\u200Bection-1",
      name: "Pro\u200Bd",
      pluginId: plugin.id,
      enabled: true,
      target: "https://tickets.example/a\u202Eb",
      authMode: "token",
      availability: "configured",
      actions: [],
    };
    const service = { list: () => Promise.resolve([connection]), listPlugins: () => Promise.resolve([plugin]), save: () => Promise.resolve(), remove: vi.fn(() => Promise.resolve()) };
    show(<IntegrationConnectionsPanel service={service} startNew />);

    expect(await screen.findByLabelText("Ad\uFFFDdress")).toBeTruthy();
    expectMarked(["Pro\uFFFDd", "Ac\uFFFDme", "tickets.example/a\uFFFDb", "K\uFFFDey"]);
    fireEvent.keyDown(screen.getByRole("button", { name: "settings.integrationConnections.moreActions Pro\uFFFDd" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem"));
    expect(await screen.findByText("settings.integrationConnections.removeTitle Pro\uFFFDd")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "settings.integrationConnections.remove" }));
    expect(service.remove).toHaveBeenCalledWith(connection.id);
  });

  it("marks them in plugin settings and installs the stored plugin", async () => {
    const source: ErrorSourceRow = {
      id: "source-1",
      pluginId: plugin.id,
      sourceType: "ac\u202Eme",
      name: "Pro\u200Bd errors",
      syncEnabled: false,
      autoDiagnosisEnabled: false,
      logLevelThreshold: "error",
      lastSyncAt: "ye\u202Esterday",
      lastSyncStatus: "ha\u200Blf_done",
      lastSyncError: "Bad\u202E token",
    };
    const installFromIndex = vi.fn(() => new Promise(() => undefined));
    show(<DataSourcesManager />, {
      errorSources: { getAll: () => Promise.resolve([source]) },
      settings: { getSystemSettings: () => Promise.resolve({}) },
      plugins: {
        list: () => Promise.resolve([plugin]),
        listDamaged: () => Promise.resolve([{ id: "bro\u200Bken", reason: "Bad\u202E file" }]),
        listAvailable: () => Promise.resolve({ indexUrl: "", data: [{ name: "ne\u200Bw", description: "He\u202Elps", artifactUrl: "", installed: false }] }),
        installFromIndex,
      },
    } as never);

    expect(await screen.findByText("Pro\uFFFDd errors")).toBeTruthy();
    await screen.findByText("bro\uFFFDken");
    expectMarked(["Ac\uFFFDme", "ac\uFFFDme", "- Bad\uFFFD token", "common.dataSourcesManager.lastSyncAt ye\uFFFDsterday - ha\uFFFDlf done", "common.dataSourcesManager.damagedReason Bad\uFFFD file"]);
    fireEvent.click(screen.getByRole("button", { name: "common.dataSourcesManager.addExternalSource" }));
    expect(await screen.findByPlaceholderText("pa\uFFFDste")).toBeTruthy();
    expectMarked(["To\uFFFDken", "Se\uFFFDcret", "E\uFFFDU"]);
    fireEvent.click(screen.getByRole("button", { name: "common.actions.cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "common.dataSourcesManager.installPlugin" }));
    expect(await screen.findByText("He\uFFFDlps")).toBeTruthy();
    fireEvent.change(document.querySelector("input[type=file]")!, { target: { files: [new File([""], "a\u202Esj.nigulp.js")] } });
    expectMarked(["ne\uFFFDw", "a\uFFFDsj.nigulp.js"]);
    fireEvent.click(screen.getByRole("button", { name: "common.dataSourcesManager.installButton" }));
    await waitFor(() => { expect(installFromIndex).toHaveBeenCalledWith("ne\u200Bw"); });
  });

  it("marks them in the list of all incidents", () => {
    const agent = createAgentServicePort({ onEvent: () => () => undefined });
    const stopSessions = installIncidentSessions(agent, new QueryClient());
    const stopExecutionEvents = installRunbookExecutionEvents(createRunbookServices({}), new QueryClient());
    useIncidentListStore.getState().setAll([
      { id: "incident-1", title: "Disk \u202Elluf", createdAt: "2026-12-01T10:00:00.000Z", prompt: "", state: "IDLE", lastMessagePreview: "Re\u200Bstart it" },
    ]);
    show(<TooltipProvider><MemoryRouter><IncidentsPage /></MemoryRouter></TooltipProvider>, { agent });
    expect(screen.getByText("Re\uFFFDstart it")).toBeTruthy();
    expectMarked(["Disk \uFFFDlluf"]);
    cleanup();
    stopSessions();
    stopExecutionEvents();
  });

  it("marks them in an incident title and renames from the stored title", () => {
    const onChange = vi.fn();
    show(<EditableTitle value={"Disk \u202Elluf"} onChange={onChange} />);
    expectMarked(["Disk \uFFFDlluf"]);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.blur(screen.getByRole("textbox"));
    expect(onChange).toHaveBeenCalledWith("Disk \u202Elluf");
  });

  it("marks them in a runbook title until it is edited", () => {
    const onTitleBlur = vi.fn();
    const noop = () => undefined;
    show(
      <TooltipProvider>
        <RunbookEditorHeader
          runbook={{ id: "r1", title: "Clear \u202Eehcac", description: "Emp\u200Bties it", actions: [] } as never}
          metaIssues={{ titleIssue: null, descriptionIssue: null }}
          currentTimeoutMinutes={15}
          currentTimeoutLabel="15m"
          idleTimeoutPresets={[]}
          onTitleChange={noop}
          onTitleBlur={onTitleBlur}
          onDescriptionChange={noop}
          onDescriptionBlur={noop}
          onIdleTimeoutChange={noop}
          onExport={noop}
          onOpenResults={noop}
          onRun={noop}
          onDelete={noop}
          onCreateRunbook={noop}
          t={((key: string) => key) as never}
        />
      </TooltipProvider>,
    );
    expect(screen.getAllByText("Emp\uFFFDties it", { selector: "p, span" })).toHaveLength(2);
    expect(screen.getByTitle("Emp\uFFFDties it")).toBeTruthy();
    expect(screen.getByDisplayValue("Emp\u200Bties it")).toBeTruthy();
    const title = screen.getByLabelText<HTMLTextAreaElement>("runbooks.runbook.runbookTitle");
    expect(title.value).toBe("Clear \uFFFDehcac");
    fireEvent.focus(title);
    expect(title.value).toBe("Clear \u202Eehcac");
    fireEvent.blur(title);
    expect(title.value).toBe("Clear \uFFFDehcac");
    expect(onTitleBlur).toHaveBeenCalledOnce();
  });

  it("marks them in a failed tool call, also when its JSON holds them as escapes", () => {
    const card: ToolCallCard = {
      toolCallId: "call-3",
      toolName: "run_runbook",
      state: "failed",
      input: { command: "ls" },
      error: String.raw`{"code":"INVALID_ARGUMENTS","message":"Bad\u202e input","issues":[{"path":"a\u200bb","message":"no\u202et set"}]}`,
    };
    show(
      <>
        <TurnTimeline
          nowMs={0}
          msg={{
            kind: "agent",
            iterations: [{ id: "i", startedAt: "2026-12-01T10:00:00.000Z", text: "", toolCallIds: ["call-3"], status: "streaming" }],
            activeIterationId: null,
            toolCalls: [card],
            finalText: null,
            status: "streaming",
          }}
        />
        <ToolCard card={card} messageId="another" />
      </>,
    );
    fireEvent.click(screen.getAllByRole("button", { expanded: false })[0]!);
    for (const text of ["Bad\uFFFD input", "a\uFFFDb", "no\uFFFDt set"]) expect(screen.getAllByText(text)).toHaveLength(2);
    expectMarked([]);
  });

  it("shows why a list did not load without hidden characters", () => {
    show(<FetchErrorState title="Failed" error={new Error("Not\u202E reachable")} onRetry={() => undefined} />);
    expect(screen.getByText("Not\uFFFD reachable")).toBeTruthy();
    expectMarked([]);
  });

  it("marks them on the cards of all runbooks", () => {
    const noop = () => undefined;
    show(
      <TooltipProvider>
        <MemoryRouter>
          <RunbookLibraryView
            runbooks={[{ id: "r1", title: "Clear \u202Eehcac", description: "Emp\u200Bties it", actions: [], updatedAt: "2026-12-01T10:00:00.000Z" }] as never}
            loading={false}
            loadError={null}
            onRetryLoad={noop}
            onOpenImportDialog={noop}
            onCreateRunbook={noop}
            onOpenRunbook={noop}
            onExportRunbooks={noop}
            onOpenRunbookResults={noop}
            t={((key: string) => key) as never}
          />
        </MemoryRouter>
      </TooltipProvider>,
    );
    for (const text of ["Clear \uFFFDehcac", "Emp\uFFFDties it"]) expect(screen.getByText(text)).toBeTruthy();
    expectMarked([]);
  });

  it("marks them in chat tool calls, also when JSON holds them as escapes", () => {
    const card: ToolCallCard = {
      toolCallId: "call-1",
      toolName: "execute_shell_command",
      state: "failed",
      input: { command: "ls \u202Etsoh" },
      output: '{"ho\\u200bst":"we\\u202eb"}',
      error: "exit\u200B 1",
      modelContext: "con\u202Etext",
    };
    const running: ToolCallCard = { toolCallId: "call-2", toolName: "too\u200Bl", state: "running", progress: "1 of\u202E 2" };
    show(
      <>
        <TurnTimeline
          nowMs={0}
          msg={{
            kind: "agent",
            iterations: [{ id: "i", startedAt: "2026-12-01T10:00:00.000Z", text: "", toolCallIds: ["call-1", "call-2"], status: "streaming" }],
            activeIterationId: null,
            toolCalls: [card, running],
            finalText: null,
            status: "streaming",
          }}
        />
        <ToolCard card={{ ...card, toolName: "too\u200Bl" }} messageId="other" />
      </>,
    );

    fireEvent.click(screen.getByText("ls \uFFFDtsoh"));
    expect(screen.getByText("we\uFFFDb")).toBeTruthy();
    expectMarked(["exit\uFFFD 1", "con\uFFFDtext", "too\uFFFDl", "1 of\uFFFD 2"]);
  });
});
