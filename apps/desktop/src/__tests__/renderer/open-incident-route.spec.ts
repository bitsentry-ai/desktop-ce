// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { openIncidentRoute } from "@bitsentry-ce/components/investigation/incidents/openIncidentRoute";
import { readComposedDraft, useIncidentDraftStore } from "@bitsentry-ce/components/investigation/incidents/incidentDraftStore";

afterEach(() => {
  useIncidentDraftStore.getState().clearDraft("incident-1");
  useIncidentDraftStore.getState().clearDraft("incident%one");
});

describe("openIncidentRoute", () => {
  it("restores a prompt deep link and removes the prompt from the route", () => {
    const navigate = vi.fn();

    const id = openIncidentRoute("?id=incident-1&prompt=Disk%20full", "incident-1", navigate);

    expect(id).toBe("incident-1");
    expect(readComposedDraft("incident-1")).toBe("Disk full");
    expect(navigate).toHaveBeenCalledWith("/incidents?id=incident-1");
  });

  it("keeps percent signs in ids and prompts without double decoding", () => {
    const navigate = vi.fn();

    const id = openIncidentRoute("?id=incident%25one&prompt=Disk%20at%20100%25", "incident%one", navigate);

    expect(id).toBe("incident%one");
    expect(readComposedDraft("incident%one")).toBe("Disk at 100%");
    expect(navigate).toHaveBeenCalledWith("/incidents?id=incident%one");
  });
});
