import {
  agentModelPriceKeys,
  findAgentModelPrice,
  priceAgentUsageCall,
  type AgentModelPrice,
  type AgentModelPriceTable,
  type AgentUsageCallTokens,
} from "./agent-usage-pricing";
import type { AgentUsageBucketClock, AgentUsageWindow } from "./agent-usage-time-buckets";
import type {
  AgentProviderKey,
  AgentUsageBucket,
  AgentUsageCostSource,
} from "./agent-usage-schemas";

/** One model call read from a CLI's local history. */
export interface AgentUsageRecord extends AgentUsageCallTokens {
  provider: AgentProviderKey;
  timestampMs: number;
  model: string;
  sessionId: string;
  /** Identifies the call across files and copies of a session. Null when the CLI records nothing to tell copies apart. */
  dedupeKey: string | null;
  reportedCostUsd: number | null;
  /** Price table keys to try before the model id, for models the CLI records without the gateway prefix. */
  priceKeys?: readonly string[];
}

function maxOrNull(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

/**
 * Counts each call once. Copies of one call (repeated content blocks, resumed
 * or forked sessions, rollouts moved between folders) share a dedupe key; the
 * copy that saw the most tokens on each channel wins, as a streamed call can be
 * written before its final usage.
 */
export function dedupeAgentUsageRecords(records: Iterable<AgentUsageRecord>): AgentUsageRecord[] {
  const keyed = new Map<string, AgentUsageRecord>();
  const result: AgentUsageRecord[] = [];
  for (const record of records) {
    if (record.dedupeKey === null) {
      result.push(record);
      continue;
    }
    const existing = keyed.get(record.dedupeKey);
    if (existing === undefined) {
      keyed.set(record.dedupeKey, { ...record });
      continue;
    }
    existing.uncachedInput = Math.max(existing.uncachedInput, record.uncachedInput);
    existing.cachedInput = Math.max(existing.cachedInput, record.cachedInput);
    existing.cacheWrite = Math.max(existing.cacheWrite, record.cacheWrite);
    existing.cacheWrite1h = Math.max(existing.cacheWrite1h, record.cacheWrite1h);
    existing.output = Math.max(existing.output, record.output);
    existing.reportedCostUsd = maxOrNull(existing.reportedCostUsd, record.reportedCostUsd);
    existing.timestampMs = Math.min(existing.timestampMs, record.timestampMs);
  }
  for (const record of keyed.values()) result.push(record);
  return result;
}

function mergeCostSource(
  current: AgentUsageCostSource | undefined,
  next: AgentUsageCostSource,
): AgentUsageCostSource {
  if (current === undefined || current === "unpriced") return next;
  if (next === "provider_reported") return next;
  return current;
}

export interface AgentUsageAggregate {
  buckets: AgentUsageBucket[];
  sessionsByProvider: Map<AgentProviderKey, number>;
  unpricedModels: string[];
}

/** Groups deduplicated calls inside the window into one bucket per local hour or day, provider and model. */
export function aggregateAgentUsage(input: {
  records: Iterable<AgentUsageRecord>;
  window: AgentUsageWindow;
  clock: AgentUsageBucketClock;
  prices: AgentModelPriceTable;
}): AgentUsageAggregate {
  const buckets = new Map<string, AgentUsageBucket>();
  const sessions = new Map<AgentProviderKey, Set<string>>();
  const unpriced = new Set<string>();
  const priceCache = new Map<string, AgentModelPrice | undefined>();

  for (const record of input.records) {
    if (record.timestampMs < input.window.sinceMs || record.timestampMs > input.window.untilMs) continue;

    const priceKeys = agentModelPriceKeys(record.model, record.priceKeys);
    const cacheKey = priceKeys.join("\0");
    if (!priceCache.has(cacheKey)) priceCache.set(cacheKey, findAgentModelPrice(input.prices, priceKeys));
    const cost = priceAgentUsageCall(record, priceCache.get(cacheKey), record.reportedCostUsd);
    if (cost.costSource === "unpriced") unpriced.add(record.model);

    const start = input.clock.bucketStart(record.timestampMs, input.window.resolution);
    const key = `${String(start)}\0${record.provider}\0${record.model}`;
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = {
        start: new Date(start).toISOString(),
        provider: record.provider,
        model: record.model,
        tokens: { uncachedInput: 0, cachedInput: 0, cacheWrite: 0, output: 0 },
        costUsd: 0,
        costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        cacheSavingsUsd: 0,
        costSource: cost.costSource,
        records: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.tokens.uncachedInput += record.uncachedInput;
    bucket.tokens.cachedInput += record.cachedInput;
    bucket.tokens.cacheWrite += record.cacheWrite;
    bucket.tokens.output += record.output;
    bucket.costUsd += cost.costUsd;
    bucket.costByType.input += cost.costByType.input;
    bucket.costByType.cacheRead += cost.costByType.cacheRead;
    bucket.costByType.cacheWrite += cost.costByType.cacheWrite;
    bucket.costByType.output += cost.costByType.output;
    bucket.cacheSavingsUsd += cost.cacheSavingsUsd;
    bucket.costSource = mergeCostSource(bucket.costSource, cost.costSource);
    bucket.records += 1;

    if (record.sessionId !== "") {
      let providerSessions = sessions.get(record.provider);
      if (providerSessions === undefined) {
        providerSessions = new Set();
        sessions.set(record.provider, providerSessions);
      }
      providerSessions.add(record.sessionId);
    }
  }

  const sorted = [...buckets.values()].sort(
    (left, right) =>
      left.start.localeCompare(right.start) ||
      left.provider.localeCompare(right.provider) ||
      left.model.localeCompare(right.model),
  );
  return {
    buckets: sorted,
    sessionsByProvider: new Map([...sessions].map(([provider, ids]) => [provider, ids.size])),
    unpricedModels: [...unpriced].sort(),
  };
}
