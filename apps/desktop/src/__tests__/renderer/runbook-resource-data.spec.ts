// @vitest-environment jsdom

import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRunbookResourceData } from "@bitsentry-ce/components/desktop/runbook/useRunbookResourceData";
import * as desktopApi from "@bitsentry-ce/components/services/desktop-api";

async function unusedIpc<T>(): Promise<T> {
  throw new Error("No resource rows in this test");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runbook provider model choices", () => {
  it.each([
    { model: "saved-model", expected: ["saved-model"] },
    { model: "", expected: [] },
  ])("offers only the saved model for an OpenAI-compatible server", async ({ model, expected }) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(desktopApi, "getDesktopApi").mockReturnValue({ llm: { getProviders: async () => ({ custom: {
      hasApiKey: true, baseUrl: "https://llm.example/v1", model, availableModels: [model, "other-model"].filter((id) => id.length > 0), isSelectable: true, isPrimary: false,
    } }) } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => React.createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useRunbookResourceData({ ipcInvoke: unusedIpc }), { wrapper });

    await waitFor(() => {
      expect(result.current.llmModelOptions.map((option) => option.modelId)).toEqual(expected);
    });
  });
});
