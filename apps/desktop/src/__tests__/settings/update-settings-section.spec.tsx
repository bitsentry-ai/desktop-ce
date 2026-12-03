// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpdateSettingsSection } from "@bitsentry-ce/components/settings/UpdateSettingsSection";
import * as desktopApiModule from "@bitsentry-ce/components/services/desktop-api";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key) => key);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("UpdateSettingsSection", () => {
  it("renders an updater status load failure", async () => {
    vi.spyOn(desktopApiModule, "getDesktopApi").mockReturnValue({ updater: {
      getState: vi.fn().mockRejectedValue(new Error("IPC unavailable")),
      onState: vi.fn(() => () => undefined),
      download: vi.fn(),
      install: vi.fn(),
    } });
    render(<UpdateSettingsSection />);

    expect(await screen.findByText("settings.updateSettingsSection.failedToLoadUpdaterStatus")).toBeTruthy();
  });
});
