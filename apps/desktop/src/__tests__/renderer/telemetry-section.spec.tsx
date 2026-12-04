// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TelemetrySection } from "@bitsentry-ce/components/settings/TelemetrySection";
import * as desktopApiModule from "@bitsentry-ce/components/services/desktop-api";
import type { DesktopTelemetryStatus } from "@bitsentry-ce/components/services/desktop-api";

import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key) => key);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("telemetry settings", () => {
  it("updates the switch after the setting changes", async () => {
    let status: DesktopTelemetryStatus = { enabled: false, canDisable: true };
    const setEnabled = vi.fn(async (enabled: boolean) => {
      status = { ...status, enabled };
      return { ok: true };
    });
    vi.spyOn(desktopApiModule, "getDesktopApi").mockReturnValue({
      telemetry: { getStatus: async () => status, setEnabled },
    });
    const client = new QueryClient();
    render(<QueryClientProvider client={client}><TelemetrySection /></QueryClientProvider>);

    fireEvent.click(await screen.findByRole("button", { name: "settings.telemetrySection.enable" }));

    expect(await screen.findByRole("button", { name: "settings.telemetrySection.disable" })).toBeTruthy();
    expect(setEnabled).toHaveBeenCalledWith(true);
  });
});
