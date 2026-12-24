import type { ProviderId as CodingAgentId } from "../settings/CodingAgentProvidersSection";

export const CODING_AGENT_PRIORITY = [
  "codex",
  "claude_code",
  "opencode",
  "antigravity",
] as const satisfies readonly CodingAgentId[];

/** Without a primary, the first connected provider in this order is used. */
export const PROVIDER_PRIORITY = [
  ...CODING_AGENT_PRIORITY,
  "openai",
  "anthropic",
  "gemini",
  "groq",
  "kilocode",
  "openrouter",
] as const;
