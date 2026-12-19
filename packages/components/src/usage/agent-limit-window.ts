import {
  AGENT_PROVIDER_KEYS,
  type AgentLimitWindow,
  type AgentLimitsReport,
  type AgentProviderKey,
} from "@bitsentry-ce/core/features/agent-usage";

const MINUTE_MS = 60_000;

const LIMIT_NEAR_CAP_PERCENT = 90;

/** True when the window reads at or past the point where the page warns that it is almost used up, as rounded on screen. */
export function isLimitNearCap(window: AgentLimitWindow): boolean {
  return Math.round(window.usedPercent) >= LIMIT_NEAR_CAP_PERCENT;
}

/** What is left of a window, 0 to 100, from its rounded use, so the shown left and used always add up to 100. */
export function limitWindowLeftPercent(window: AgentLimitWindow): number {
  return Math.min(100, Math.max(0, 100 - Math.round(window.usedPercent)));
}

/**
 * How far through its window the limit is, 0 to 100, from when it resets and how long it lasts. Null when either is
 * unknown, so the meter shows no tick rather than a guessed one.
 */
export function limitWindowElapsedPercent(window: AgentLimitWindow, nowMs: number): number | null {
  if (window.resetsAt === null || window.windowMinutes === null) return null;
  const resetsAtMs = Date.parse(window.resetsAt);
  if (Number.isNaN(resetsAtMs)) return null;
  const lengthMs = window.windowMinutes * MINUTE_MS;
  const elapsed = ((nowMs - (resetsAtMs - lengthMs)) / lengthMs) * 100;
  return Math.min(100, Math.max(0, elapsed));
}

/** Milliseconds until the window resets, never below zero. Null when the reset time is unknown. */
export function limitWindowRemainingMs(window: AgentLimitWindow, nowMs: number): number | null {
  if (window.resetsAt === null) return null;
  const resetsAtMs = Date.parse(window.resetsAt);
  if (Number.isNaN(resetsAtMs)) return null;
  return Math.max(0, resetsAtMs - nowMs);
}

/** One limit window together with the coding agent it belongs to. */
export interface AgentLimitWindowOf {
  provider: AgentProviderKey;
  window: AgentLimitWindow;
}

/**
 * The window closest to its cap across every coding agent in the report: the highest used percent, with a tie going
 * to the agent that comes first in AGENT_PROVIDER_KEYS. Null when no agent reports a window.
 */
export function closestLimitWindow(report: AgentLimitsReport): AgentLimitWindowOf | null {
  let closest: AgentLimitWindowOf | null = null;
  for (const provider of AGENT_PROVIDER_KEYS) {
    const limits = report.providers.find((entry) => entry.provider === provider);
    for (const window of limits?.windows ?? []) {
      if (closest === null || window.usedPercent > closest.window.usedPercent) closest = { provider, window };
    }
  }
  return closest;
}
