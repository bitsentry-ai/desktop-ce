import { describe, expect, it } from "vitest";
import { providerModelIds } from "@bitsentry-ce/components/desktop/runbook/useRunbookResourceData";
import type { LLMProviderDto } from "@bitsentry-ce/components/services";

function provider(overrides: Partial<LLMProviderDto> = {}): LLMProviderDto {
  return {
    id: "custom",
    providerKey: "openai_compatible",
    displayName: "Custom",
    providerType: "third_party",
    baseUrl: "https://llm.example/v1",
    hasApiKey: true,
    isConfigured: true,
    model: "saved-model",
    availableModels: ["saved-model", "other-model"],
    isPrimary: false,
    isSelectable: true,
    lastTestedAt: null,
    testStatus: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("runbook provider model choices", () => {
  it("offers only the saved model for an OpenAI-compatible server", () => {
    expect(providerModelIds(provider())).toEqual(["saved-model"]);
    expect(providerModelIds(provider({ model: null }))).toEqual([]);
  });
});
