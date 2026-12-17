import { z } from "zod";

/** Coding agent CLIs whose usage, limits and accounts the app reads. Order is display order. */
export const agentProviderKeySchema = z.enum([
  "claude_code",
  "codex",
  "opencode",
  "antigravity",
]);
export type AgentProviderKey = z.infer<typeof agentProviderKeySchema>;
export const AGENT_PROVIDER_KEYS = agentProviderKeySchema.options;

export const agentUsageRangeSchema = z.enum(["24h", "7d", "30d", "90d"]);
export type AgentUsageRange = z.infer<typeof agentUsageRangeSchema>;

export const agentUsageResolutionSchema = z.enum(["hour", "day"]);
export type AgentUsageResolution = z.infer<typeof agentUsageResolutionSchema>;

export const agentUsageCostSourceSchema = z.enum([
  "provider_reported",
  "price_list",
  "unpriced",
]);
export type AgentUsageCostSource = z.infer<typeof agentUsageCostSourceSchema>;

export const agentUsageSourceStatusSchema = z.enum([
  "ok",
  "not_allowed",
  "not_found",
  "partial",
  "failed",
]);
export type AgentUsageSourceStatus = z.infer<typeof agentUsageSourceStatusSchema>;

const agentNoticeCodeSchema = z.enum([
  "usage_not_allowed",
  "usage_history_not_found",
  "usage_files_skipped",
  "usage_records_skipped",
  "usage_read_failed",
  "limits_not_allowed",
  "limits_not_installed",
  "limits_not_signed_in",
  "limits_not_supported",
  "limits_opencode_go_unavailable",
  "limits_read_failed",
  "account_status_unknown",
  "account_providers_connected",
  "account_sign_in_needs_terminal",
  "sign_in_not_supported",
  "sign_in_cli_missing",
  "sign_in_failed",
  "sign_in_timed_out",
  "sign_in_unexpected_url",
  "sign_out_failed",
]);
/**
 * Stable codes for every message the main process shows to users. The renderer
 * translates each code; `count` fills the one number a message can carry.
 */
export type AgentNoticeCode = z.infer<typeof agentNoticeCodeSchema>;

const agentNoticeSchema = z.object({
  code: agentNoticeCodeSchema,
  count: z.number().int().nonnegative().optional(),
});
export type AgentNotice = z.infer<typeof agentNoticeSchema>;

/** Token counts of one bucket. */
export interface AgentUsageTokens {
  uncachedInput: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

/** Estimated cost of one bucket by token type, in USD at list price. */
export interface AgentUsageCost {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** Usage of one provider and model in one local hour or day. */
export interface AgentUsageBucket {
  start: string;
  provider: AgentProviderKey;
  model: string;
  tokens: AgentUsageTokens;
  costUsd: number;
  costByType: AgentUsageCost;
  cacheSavingsUsd: number;
  costSource: AgentUsageCostSource;
  records: number;
}

/** How reading one provider's history went. */
export interface AgentUsageSource {
  provider: AgentProviderKey;
  status: AgentUsageSourceStatus;
  sessions: number;
  scannedFiles: number;
  skippedFiles: number;
  notice?: AgentNotice;
}

/** Where the price list came from and which models it has no price for. */
export interface AgentUsagePrices {
  source: string;
  generatedAt: string;
  unpricedModels: string[];
}

/** Usage of every provider over one range. */
export interface AgentUsageSummary {
  range: AgentUsageRange;
  resolution: AgentUsageResolution;
  timeZone: string;
  since: string;
  until: string;
  readAt: string;
  buckets: AgentUsageBucket[];
  sources: AgentUsageSource[];
  prices: AgentUsagePrices;
}

export const agentLimitWindowKindSchema = z.enum([
  "session",
  "weekly",
  "monthly",
  "other",
]);
export type AgentLimitWindowKind = z.infer<typeof agentLimitWindowKindSchema>;

/** One rate limit window. `usedPercent` is 0 to 100. */
export interface AgentLimitWindow {
  id: string;
  kind: AgentLimitWindowKind;
  scope?: string;
  usedPercent: number;
  resetsAt: string | null;
  windowMinutes: number | null;
}

export const agentLimitsUnavailableReasonSchema = z.enum([
  "not_allowed",
  "not_installed",
  "not_signed_in",
  "not_supported",
  "failed",
]);
export type AgentLimitsUnavailableReason = z.infer<
  typeof agentLimitsUnavailableReasonSchema
>;

/** One provider's limits, or why they are not available. */
export interface AgentProviderLimits {
  provider: AgentProviderKey;
  checkedAt: string;
  plan?: string;
  windows: AgentLimitWindow[];
  unavailable?: { reason: AgentLimitsUnavailableReason; notice: AgentNotice };
}

/** Limits of every provider. */
export interface AgentLimitsReport {
  checkedAt: string;
  providers: AgentProviderLimits[];
}

export const agentAccountMethodSchema = z.enum([
  "subscription",
  "api_key",
  "other",
]);
export type AgentAccountMethod = z.infer<typeof agentAccountMethodSchema>;

/** Who is signed in to one CLI. Never holds a credential. */
export interface AgentAccount {
  provider: AgentProviderKey;
  installed: boolean;
  version: string | null;
  signedIn: boolean | null;
  method?: AgentAccountMethod;
  email?: string;
  plan?: string;
  canSignIn: boolean;
  canSignOut: boolean;
  notice?: AgentNotice;
}

const agentSignInPhaseSchema = z.enum([
  "starting",
  "waiting",
  "verifying",
  "succeeded",
  "failed",
  "cancelled",
]);
export type AgentSignInPhase = z.infer<typeof agentSignInPhaseSchema>;

export const agentSignInStateSchema = z.object({
  provider: agentProviderKeySchema,
  flowId: z.string(),
  phase: agentSignInPhaseSchema,
  url: z.url({ protocol: /^https$/ }).optional(),
  userCode: z.string().optional(),
  notice: agentNoticeSchema.optional(),
});
export type AgentSignInState = z.infer<typeof agentSignInStateSchema>;

export const agentUsageAccessSchema = z.record(agentProviderKeySchema, z.boolean());
export type AgentUsageAccess = z.infer<typeof agentUsageAccessSchema>;

export const agentUsageSummaryInputSchema = z.object({
  range: agentUsageRangeSchema,
  timeZone: z.string().min(1).max(100),
});
export type AgentUsageSummaryInput = z.infer<typeof agentUsageSummaryInputSchema>;

export const agentLimitsInputSchema = z.object({ refresh: z.boolean() });
export type AgentLimitsInput = z.infer<typeof agentLimitsInputSchema>;

export const agentUsageSetAccessInputSchema = z.tuple([
  agentProviderKeySchema,
  z.boolean(),
]);

export const agentCancelSignInInputSchema = z.tuple([
  agentProviderKeySchema,
  z.string().min(1).max(200),
]);
