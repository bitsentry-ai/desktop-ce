// @vitest-environment jsdom

import { fireEvent, screen } from "@testing-library/react";
import { useLocation, useNavigate } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { renderDesktopRendererEntry } from "@bitsentry-ce/components/desktop/renderDesktopRendererEntry";
import { requireIncidentSessions } from "@bitsentry-ce/components/investigation/incidents/useIncidentAgentEvents";
import type { DesktopStateBootstrapProps } from "@bitsentry-ce/components/desktop/DesktopStateBootstrapView";
import { createAgentServicePort } from "../helpers/createAgentServicePort";
import { createRunbookServices } from "../helpers/createRunbookServices";
import * as posthog from "@bitsentry-ce/components/desktop/DesktopPosthogRenderer";
import * as sentry from "@bitsentry-ce/components/desktop/DesktopSentryRenderer";
import * as workspace from "@bitsentry-ce/components/desktop/desktop-state/installDesktopWorkspace";

vi.spyOn(posthog, "captureDesktopPageview").mockImplementation(() => undefined);
vi.spyOn(posthog, "captureDesktopAnalyticsEvent").mockImplementation(() => undefined);
vi.spyOn(sentry, "traceDesktopNavigation").mockImplementation(() => undefined);

function RouteProbe() {
  requireIncidentSessions();
  const location = useLocation();
  const navigate = useNavigate();
  return <><span>{location.pathname}</span><button type="button" onClick={() => { void navigate("/runbooks"); }}>Leave incidents</button><button type="button" onClick={() => { void navigate("/incidents?id=incident-1"); }}>Return incidents</button></>;
}

function Bootstrap({ children }: DesktopStateBootstrapProps) {
  return children;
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
    await vi.waitFor(() => { expect(getStatus).toHaveBeenCalledTimes(2); });
    window.dispatchEvent(new Event("unload"));
  });
});
