import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopRouteAnalytics } from "@bitsentry-ce/components/desktop/createDesktopRouteAnalytics";
import * as posthog from "@bitsentry-ce/components/desktop/DesktopPosthogRenderer";
import * as sentry from "@bitsentry-ce/components/desktop/DesktopSentryRenderer";

afterEach(() => { vi.restoreAllMocks(); });

describe("desktop route analytics", () => {
  it("tracks page views, navigation and changed settings sections once", () => {
    const pageview = vi.spyOn(posthog, "captureDesktopPageview").mockImplementation(() => undefined);
    const event = vi.spyOn(posthog, "captureDesktopAnalyticsEvent").mockImplementation(() => undefined);
    const navigation = vi.spyOn(sentry, "traceDesktopNavigation").mockImplementation(() => undefined);
    const track = createDesktopRouteAnalytics();

    track("/incidents", "");
    track("/incidents", "");
    track("/app-settings", "#llm-providers");
    track("/app-settings", "#llm-providers");
    track("/app-settings", "#general");
    track("/incidents", "");

    expect(pageview.mock.calls.map(([path]) => path)).toEqual(["/incidents", "/app-settings", "/incidents"]);
    expect(navigation.mock.calls.map(([path]) => path)).toEqual(["/app-settings", "/incidents"]);
    expect(event.mock.calls.map(([, properties]) => properties)).toEqual([{ section: "llm-providers" }, { section: "general" }]);
  });
});
