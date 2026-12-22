// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { openIncidentRoute } from "@bitsentry-ce/components/investigation/incidents/openIncidentRoute";
import { readComposedDraft, useIncidentDraftStore } from "@bitsentry-ce/components/investigation/incidents/incidentDraftStore";

afterEach(() => {
  useIncidentDraftStore.getState().clearDraft("incident-1");
  useIncidentDraftStore.getState().clearDraft("incident%one");
});

describe("openIncidentRoute", () => {
  it("restores a prompt deep link as the incident's draft", () => {
    const id = openIncidentRoute("?id=incident-1&prompt=Disk%20full", "incident-1", () => undefined);

    expect(id).toBe("incident-1");
    expect(readComposedDraft("incident-1")).toBe("Disk full");
  });

  it("keeps percent signs in ids and prompts without double decoding", () => {
    const id = openIncidentRoute("?id=incident%25one&prompt=Disk%20at%20100%25", "incident%one", () => undefined);

    expect(id).toBe("incident%one");
    expect(readComposedDraft("incident%one")).toBe("Disk at 100%");
  });
});
