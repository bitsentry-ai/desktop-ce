import type { ProviderId as CodingAgentId } from "../settings/CodingAgentProvidersSection";

export const CODING_AGENT_PRIORITY = [
  "codex",
  "claude_code",
  "opencode",
  "antigravity",
] as const satisfies readonly CodingAgentId[];
