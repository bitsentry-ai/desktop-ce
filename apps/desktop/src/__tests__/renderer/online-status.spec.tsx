// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import OfflineIndicator from "@bitsentry-ce/components/desktop/OfflineIndicator";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key) => key);

afterEach(cleanup);

describe("desktop connection status", () => {
  it("shows bridge reachability and updates on connection events", () => {
    let reachable = false;
    render(<OfflineIndicator getDesktopConnectionStatus={() => reachable} />);
    expect(screen.getByText("common.offlineIndicator.youAreOfflineLocalData")).toBeTruthy();

    reachable = true;
    act(() => { window.dispatchEvent(new Event("bitsentry:connection-status")); });

    expect(screen.queryByText("common.offlineIndicator.youAreOfflineLocalData")).toBeNull();
  });
});
