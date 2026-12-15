import {
  AGENT_PROVIDER_KEYS,
  AgentUsageBucketClock,
  type AgentProviderKey,
  type AgentUsageBucket,
  type AgentUsageCost,
  type AgentUsageSource,
  type AgentUsageSummary,
  type AgentUsageTokens,
} from "@bitsentry-ce/core/features/agent-usage";
import type { UsageMeasure } from "./usage-url-state";

const HOUR_MS = 3_600_000;
const NEXT_DAY_STEP_MS = 26 * HOUR_MS;
const SHARE_STEPS = 1000;

function processedTokens(tokens: AgentUsageTokens): number {
  return tokens.uncachedInput + tokens.cachedInput + tokens.cacheWrite + tokens.output;
}

function isPriced(bucket: AgentUsageBucket): boolean {
  return bucket.costSource !== "unpriced";
}

/** True when the cost of these buckets is known: none at all, or at least one with a price. */
function costKnown(buckets: readonly AgentUsageBucket[]): boolean {
  return buckets.length === 0 || buckets.some(isPriced);
}

function bucketValue(bucket: AgentUsageBucket, measure: UsageMeasure): number {
  if (measure === "cost") return bucket.costUsd;
  return processedTokens(bucket.tokens);
}

/**
 * Turns values into percentages with one decimal that add up to exactly 100 (largest remainder), so a list of
 * shares never reads 99.9% or 100.1%. All zeros when the values add up to nothing.
 */
export function sharesOfTotal(values: readonly number[]): number[] {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return values.map(() => 0);
  const exact = values.map((value) => (value / total) * SHARE_STEPS);
  const floors = exact.map((value) => Math.floor(value));
  let missing = SHARE_STEPS - floors.reduce((sum, value) => sum + value, 0);
  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((left, right) => right.remainder - left.remainder);
  for (const { index } of byRemainder) {
    if (missing <= 0) break;
    floors[index] = (floors[index] ?? 0) + 1;
    missing -= 1;
  }
  return floors.map((value) => value / 10);
}

/** The sums the page's headline, tiles and by-type bar show. */
export interface UsageTotals {
  costUsd: number;
  processedTokens: number;
  tokens: AgentUsageTokens;
  costByType: AgentUsageCost;
  cacheSavingsUsd: number;
  sessions: number;
  /** False when there was usage but none of it had a price, so the cost is unknown rather than zero. */
  costKnown: boolean;
}

/** Adds up every bucket, and the distinct sessions each agent reported. */
export function usageTotals(summary: AgentUsageSummary): UsageTotals {
  const totals: UsageTotals = {
    costUsd: 0,
    processedTokens: 0,
    tokens: { uncachedInput: 0, cachedInput: 0, cacheWrite: 0, output: 0 },
    costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    cacheSavingsUsd: 0,
    sessions: summary.sources.reduce((sum, source) => sum + source.sessions, 0),
    costKnown: costKnown(summary.buckets),
  };
  for (const bucket of summary.buckets) {
    totals.costUsd += bucket.costUsd;
    totals.processedTokens += processedTokens(bucket.tokens);
    totals.tokens.uncachedInput += bucket.tokens.uncachedInput;
    totals.tokens.cachedInput += bucket.tokens.cachedInput;
    totals.tokens.cacheWrite += bucket.tokens.cacheWrite;
    totals.tokens.output += bucket.tokens.output;
    totals.costByType.input += bucket.costByType.input;
    totals.costByType.cacheRead += bucket.costByType.cacheRead;
    totals.costByType.cacheWrite += bucket.costByType.cacheWrite;
    totals.costByType.output += bucket.costByType.output;
    totals.cacheSavingsUsd += bucket.cacheSavingsUsd;
  }
  return totals;
}

/** One coding agent's line in the list beside the chart. */
export interface AgentUsageRow {
  provider: AgentProviderKey;
  costUsd: number;
  processedTokens: number;
  sessions: number;
  /** Share of the measure, 0 to 100 with one decimal; the shares of all agents add up to 100. */
  share: number;
  hasData: boolean;
  /** False when the agent only ran models without a price, so its cost is unknown rather than zero. */
  costKnown: boolean;
  source: AgentUsageSource | undefined;
}

/** One row per known agent, agents with data first, largest measure first, then the rest in their fixed order. */
export function agentUsageRows(summary: AgentUsageSummary, measure: UsageMeasure): AgentUsageRow[] {
  const rows = AGENT_PROVIDER_KEYS.map((provider): AgentUsageRow => {
    const buckets = summary.buckets.filter((bucket) => bucket.provider === provider);
    const source = summary.sources.find((candidate) => candidate.provider === provider);
    return {
      provider,
      costUsd: buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
      processedTokens: buckets.reduce((sum, bucket) => sum + processedTokens(bucket.tokens), 0),
      sessions: source?.sessions ?? 0,
      share: 0,
      hasData: buckets.length > 0,
      costKnown: costKnown(buckets),
      source,
    };
  });
  const measureOf = (row: AgentUsageRow) => (measure === "cost" ? row.costUsd : row.processedTokens);
  const shares = sharesOfTotal(rows.map(measureOf));
  rows.forEach((row, index) => {
    row.share = shares[index] ?? 0;
  });
  const order = (provider: AgentProviderKey) => AGENT_PROVIDER_KEYS.indexOf(provider);
  return rows.sort((left, right) => {
    if (left.hasData !== right.hasData) return left.hasData ? -1 : 1;
    return measureOf(right) - measureOf(left) || order(left.provider) - order(right.provider);
  });
}

/** One model in the Breakdown table. */
export interface ModelUsageRow {
  provider: AgentProviderKey;
  model: string;
  costUsd: number;
  processedTokens: number;
  /** False when no call of this model had a price, so its cost is unknown rather than zero. */
  priced: boolean;
  /** Share of the measure, 0 to 100. Null for an unpriced model in the Cost view. */
  share: number | null;
}

/** One row per agent and model, largest measure first. Unpriced models sort below priced ones in the Cost view. */
export function modelUsageRows(summary: AgentUsageSummary, measure: UsageMeasure): ModelUsageRow[] {
  const unpriced = new Set(summary.prices.unpricedModels);
  const byModel = new Map<string, ModelUsageRow>();
  for (const bucket of summary.buckets) {
    const key = `${bucket.provider}\0${bucket.model}`;
    let row = byModel.get(key);
    if (row === undefined) {
      row = { provider: bucket.provider, model: bucket.model, costUsd: 0, processedTokens: 0, priced: false, share: null };
      byModel.set(key, row);
    }
    row.costUsd += bucket.costUsd;
    row.processedTokens += processedTokens(bucket.tokens);
    if (bucket.costSource !== "unpriced") row.priced = true;
  }
  const rows = [...byModel.values()];
  for (const row of rows) {
    if (unpriced.has(row.model) && row.costUsd === 0) row.priced = false;
  }
  const counted = rows.filter((row) => measure === "tokens" || row.priced);
  const shares = sharesOfTotal(counted.map((row) => (measure === "cost" ? row.costUsd : row.processedTokens)));
  counted.forEach((row, index) => {
    row.share = shares[index] ?? 0;
  });
  const measureOf = (row: ModelUsageRow) => (measure === "cost" ? row.costUsd : row.processedTokens);
  return rows.sort((left, right) => {
    if (measure === "cost" && left.priced !== right.priced) return left.priced ? -1 : 1;
    return measureOf(right) - measureOf(left) || right.processedTokens - left.processedTokens;
  });
}

/** One bar of the chart: the start of its hour or day and each agent's value inside it. */
export interface UsageSeriesPoint {
  start: number;
  values: Record<AgentProviderKey, number>;
  total: number;
  costUsd: number;
  processedTokens: number;
  /** False when the hour or day had usage but none of it had a price. */
  costKnown: boolean;
}

function emptyValues(): Record<AgentProviderKey, number> {
  return { claude_code: 0, codex: 0, opencode: 0, antigravity: 0 };
}

function bucketStarts(summary: AgentUsageSummary, clock: AgentUsageBucketClock): number[] {
  const sinceMs = Date.parse(summary.since);
  const untilMs = Date.parse(summary.until);
  const starts: number[] = [];
  let start = clock.bucketStart(sinceMs, summary.resolution);
  const step = summary.resolution === "hour" ? HOUR_MS : NEXT_DAY_STEP_MS;
  while (start <= untilMs) {
    starts.push(start);
    start = clock.bucketStart(start + step, summary.resolution);
  }
  return starts;
}

/**
 * One point per local hour (24h) or local day in the summary's window and time zone, oldest first. Hours or days
 * with no usage are present with zeros, so the chart always shows the whole range.
 */
export function usageSeries(summary: AgentUsageSummary, measure: UsageMeasure): UsageSeriesPoint[] {
  const clock = new AgentUsageBucketClock(summary.timeZone);
  const points = bucketStarts(summary, clock).map(
    (start): UsageSeriesPoint => ({
      start,
      values: emptyValues(),
      total: 0,
      costUsd: 0,
      processedTokens: 0,
      costKnown: true,
    }),
  );
  const byStart = new Map(points.map((point) => [point.start, point]));
  const pricedStarts = new Set<number>();
  for (const bucket of summary.buckets) {
    const point = byStart.get(clock.bucketStart(Date.parse(bucket.start), summary.resolution));
    if (point === undefined) continue;
    if (isPriced(bucket)) pricedStarts.add(point.start);
    point.costKnown = pricedStarts.has(point.start);
    const value = bucketValue(bucket, measure);
    point.values[bucket.provider] += value;
    point.total += value;
    point.costUsd += bucket.costUsd;
    point.processedTokens += processedTokens(bucket.tokens);
  }
  return points;
}
