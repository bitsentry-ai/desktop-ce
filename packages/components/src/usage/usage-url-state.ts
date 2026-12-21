import { z } from "zod";
import { agentUsageRangeSchema, type AgentUsageRange } from "@bitsentry-ce/core/features/agent-usage";

const usageViewSchema = z.enum(["cost", "tokens", "limits"]);
export type UsageView = z.infer<typeof usageViewSchema>;

/** What the Cost and Tokens views measure. */
export type UsageMeasure = Exclude<UsageView, "limits">;

/** The view and range the page shows, read from `?view=` and `?range=` so a reload keeps them. */
export interface UsageUrlState {
  view: UsageView;
  range: AgentUsageRange;
}

const DEFAULT_STATE: UsageUrlState = { view: "cost", range: "30d" };

/** Reads the page state from the query string; a missing or unknown value falls back to Cost over 30 days. */
export function readUsageUrlState(params: URLSearchParams): UsageUrlState {
  const view = usageViewSchema.safeParse(params.get("view"));
  const range = agentUsageRangeSchema.safeParse(params.get("range"));
  return {
    view: view.success ? view.data : DEFAULT_STATE.view,
    range: range.success ? range.data : DEFAULT_STATE.range,
  };
}

/** A copy of `params` with the changed state written in, keeping any other parameter. */
export function writeUsageUrlState(params: URLSearchParams, next: Partial<UsageUrlState>): URLSearchParams {
  const copy = new URLSearchParams(params);
  const state = { ...readUsageUrlState(params), ...next };
  copy.set("view", state.view);
  copy.set("range", state.range);
  return copy;
}
