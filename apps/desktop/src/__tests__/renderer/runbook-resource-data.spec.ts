// @vitest-environment jsdom

import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRunbookResourceData, providerModelIds } from "@bitsentry-ce/components/desktop/runbook/useRunbookResourceData";
import * as desktopApi from "@bitsentry-ce/components/services/desktop-api";
import type { LLMProviderDto } from "@bitsentry-ce/components/services";

function unusedIpc<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

function provider(overrides: Partial<LLMProviderDto> = {}): LLMProviderDto {
  return {
    id: "custom", providerKey: "openai_compatible", displayName: "Custom", providerType: "third_party",
    baseUrl: "https://llm.example/v1", hasApiKey: true, isConfigured: true, model: "saved-model",
    availableModels: ["saved-model", "other-model"], isPrimary: false, isSelectable: true,
    lastTestedAt: null, testStatus: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runbook provider model choices", () => {
  it("offers no model for an OpenAI-compatible server whose saved model is null", () => {
    expect(providerModelIds(provider({ model: null }))).toEqual([]);
  });

  it.each([
    { model: "saved-model", expected: ["saved-model"] },
    { model: "", expected: [] },
  ])("offers only the saved model for an OpenAI-compatible server", async ({ model, expected }) => {
    vi.spyOn(desktopApi, "getDesktopApi").mockReturnValue({ llm: { getProviders: async () => ({ custom: {
      hasApiKey: true, baseUrl: "https://llm.example/v1", model, availableModels: [model, "other-model"].filter((id) => typeof id === "string" && id.length > 0), isSelectable: true, isPrimary: false,
    } }) } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => React.createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useRunbookResourceData({ ipcInvoke: unusedIpc }), { wrapper });

    await waitFor(() => {
      expect(result.current.llmModelOptions.map((option) => option.modelId)).toEqual(expected);
    });
  });
});
