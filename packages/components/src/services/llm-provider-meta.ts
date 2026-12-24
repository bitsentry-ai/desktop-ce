import type { LLMProviderDto } from "./contracts";

/** The name and kind each LLM provider goes by on screen. */
export const LLM_PROVIDER_META = new Map<string, Pick<LLMProviderDto, "displayName" | "providerType">>([
  ["groq", { displayName: "Groq", providerType: "third_party" }],
  ["kilocode", { displayName: "KiloCode", providerType: "third_party" }],
  ["openai", { displayName: "OpenAI", providerType: "research_lab" }],
  ["anthropic", { displayName: "Anthropic", providerType: "research_lab" }],
  ["gemini", { displayName: "Gemini", providerType: "research_lab" }],
  ["openrouter", { displayName: "OpenRouter", providerType: "third_party" }],
  ["claude_code", { displayName: "Claude Code", providerType: "research_lab" }],
  ["codex", { displayName: "Codex", providerType: "research_lab" }],
  ["opencode", { displayName: "OpenCode", providerType: "research_lab" }],
  ["antigravity", { displayName: "Antigravity", providerType: "research_lab" }],
]);
