// @vitest-environment jsdom

import { act, fireEvent, screen } from "@testing-library/react";
import { useLocation, useNavigate } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { renderDesktopRendererEntry } from "@bitsentry-ce/components/desktop/renderDesktopRendererEntry";
import { requireIncidentSessions, useIncidentSessionStore } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";
import type { DesktopStateBootstrapProps } from "@bitsentry-ce/components/desktop/DesktopStateBootstrapView";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import { createRunbookServices } from "../helpers/createRunbookServices";
import * as posthog from "@bitsentry-ce/components/desktop/DesktopPosthogRenderer";
import * as sentry from "@bitsentry-ce/components/desktop/DesktopSentryRenderer";
import * as workspace from "@bitsentry-ce/components/desktop/desktop-state/installDesktopWorkspace";
import { useDesktopProviderConfigs } from "@bitsentry-ce/components/desktop/useDesktopProviderConfigs";
import * as desktopApi from "@bitsentry-ce/components/services/desktop-api";

vi.spyOn(posthog, "captureDesktopPageview").mockImplementation(() => undefined);
vi.spyOn(posthog, "captureDesktopAnalyticsEvent").mockImplementation(() => undefined);
vi.spyOn(sentry, "traceDesktopNavigation").mockImplementation(() => undefined);

function RouteProbe() {
  requireIncidentSessions();
  useDesktopProviderConfigs();
  const location = useLocation();
  const navigate = useNavigate();
  return <><span>{location.pathname}</span><button type="button" onClick={() => { void navigate("/runbooks"); }}>Leave incidents</button><button type="button" onClick={() => { void navigate("/incidents?id=incident-1"); }}>Return incidents</button></>;
}

function Bootstrap({ children }: DesktopStateBootstrapProps) {
  return children;
}

function BrokenApp(): never {
  throw new Error("render exploded");
}

function IncidentsSubscriberProbe() {
  requireIncidentSessions();
  const messagesMap = useIncidentSessionStore((state) => state.messagesMap);
  const location = useLocation();
  return <span>{`${location.pathname}:${String(Object.keys(messagesMap).length)}`}</span>;
}

describe("desktop renderer incident sessions", () => {
  it("keeps sessions installed when navigating away from incidents", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    localStorage.setItem("bitsentry.e2e.enabled", "true");
    localStorage.setItem("bitsentry.e2e.initialRoute", "/incidents?id=incident-1");
    localStorage.setItem("bitsentry_incidents", JSON.stringify([{ id: "incident-1", title: "Incident", createdAt: "2026-10-01T00:00:00.000Z", prompt: "Check", state: "RUNNING", sessionId: "session-1" }]));
    const getStatus = vi.fn(async () => ({ sessionId: "session-1", state: "RUNNING" as const, startedAt: "2026-10-01T00:00:00.000Z", currentToolCallId: null }));
    const agent = createAgentServicePort({ getStatus });
    vi.spyOn(workspace, "installDesktopWorkspace").mockReturnValue({
      getSnapshot: () => true,
      subscribe: () => () => undefined,
      dispose: () => undefined,
    });
    await renderDesktopRendererEntry({
      App: RouteProbe,
      DesktopStateBootstrap: Bootstrap,
      services: { agent, runbooks: createRunbookServices() },
      initDesktopAnalytics: () => undefined,
      initSentryRenderer: async () => undefined,
    });

    expect(await screen.findByText("/incidents")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Leave incidents" }));
    expect(await screen.findByText("/runbooks")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Return incidents" }));
    expect(await screen.findByText("/incidents")).toBeTruthy();
    await vi.waitFor(() => { expect(getStatus).toHaveBeenCalledTimes(1); });
    window.dispatchEvent(new Event("unload"));
  });

  it("reports caught render errors through the desktop exception reporter", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const capture = vi.spyOn(sentry, "captureRendererException").mockImplementation(() => undefined);
    vi.spyOn(workspace, "installDesktopWorkspace").mockReturnValue({
      getSnapshot: () => true,
      subscribe: () => () => undefined,
      dispose: () => undefined,
    });

    await renderDesktopRendererEntry({
      App: BrokenApp,
      DesktopStateBootstrap: Bootstrap,
      services: { agent: createAgentServicePort(), runbooks: createRunbookServices() },
      initDesktopAnalytics: () => undefined,
      initSentryRenderer: async () => undefined,
    });

    await vi.waitFor(() => {
      expect(capture).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ componentStack: expect.any(String) }));
    });
    window.dispatchEvent(new Event("unload"));
    capture.mockRestore();
  });

  it("refreshes provider configs when the Electron window gains focus", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const getProviders = vi.fn(async () => ({}));
    const api = vi.spyOn(desktopApi, "getDesktopApi").mockReturnValue({ llm: { getProviders } });
    vi.spyOn(workspace, "installDesktopWorkspace").mockReturnValue({
      getSnapshot: () => true,
      subscribe: () => () => undefined,
      dispose: () => undefined,
    });
    try {
      await renderDesktopRendererEntry({
        App: RouteProbe,
        DesktopStateBootstrap: Bootstrap,
        services: { agent: createAgentServicePort(), runbooks: createRunbookServices() },
        initDesktopAnalytics: () => undefined,
        initSentryRenderer: async () => undefined,
      });
      await vi.waitFor(() => { expect(getProviders).toHaveBeenCalledTimes(1); });

      window.dispatchEvent(new Event("focus"));

      await vi.waitFor(() => { expect(getProviders).toHaveBeenCalledTimes(2); });
    } finally {
      window.dispatchEvent(new Event("unload"));
      api.mockRestore();
    }
  });

  it("does not report a render error when unloading while on /incidents", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    localStorage.setItem("bitsentry.e2e.enabled", "true");
    localStorage.setItem("bitsentry.e2e.initialRoute", "/incidents?id=incident-1");
    const capture = vi.spyOn(sentry, "captureRendererException").mockImplementation(() => undefined);
    const workspaceSpy = vi.spyOn(workspace, "installDesktopWorkspace").mockReturnValue({
      getSnapshot: () => true,
      subscribe: () => () => undefined,
      dispose: () => undefined,
    });
    try {
      await renderDesktopRendererEntry({
        App: IncidentsSubscriberProbe,
        DesktopStateBootstrap: Bootstrap,
        services: { agent: createAgentServicePort(), runbooks: createRunbookServices() },
        initDesktopAnalytics: () => undefined,
        initSentryRenderer: async () => undefined,
      });

      expect(await screen.findByText("/incidents:0")).toBeTruthy();
      await act(async () => {
        window.dispatchEvent(new Event("unload"));
      });
      expect(capture).not.toHaveBeenCalled();
    } finally {
      workspaceSpy.mockRestore();
      capture.mockRestore();
      localStorage.removeItem("bitsentry.e2e.enabled");
      localStorage.removeItem("bitsentry.e2e.initialRoute");
    }
  });
});
