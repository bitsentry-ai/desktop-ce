import type { AgentProviderKey } from "@bitsentry-ce/core/features/agent-usage";

const AGENT_SERIES_COLOR: Record<AgentProviderKey, string> = {
  codex: "hsl(var(--chart-1))",
  claude_code: "hsl(var(--chart-2))",
  opencode: "hsl(var(--chart-3))",
  antigravity: "hsl(var(--chart-4))",
};

/** The order the chart stacks agents in, bottom first. Fixed, like the colours. */
export const AGENT_SERIES_ORDER: readonly AgentProviderKey[] = ["codex", "claude_code", "opencode", "antigravity"];

/**
 * Each coding agent's chart colour, bound to the agent and never to its rank, so a colour means the same agent on
 * every range and view. The tokens live in `theme/colors.css`; `--chart-5` waits for the next agent.
 */
export function agentSeriesColor(provider: AgentProviderKey): string {
  return AGENT_SERIES_COLOR[provider];
}
