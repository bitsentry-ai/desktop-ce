import type { AgentUsageCost, AgentUsageCostSource } from "./agent-usage-schemas";

/** Rates that apply once a request's prompt is larger than `thresholdTokens`. USD per token. Cache rates it leaves out scale with its input rate. */
export interface AgentModelPriceTier {
  thresholdTokens: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

/** List price of one model in USD per token. `tiers` are sorted by threshold, highest first. */
export interface AgentModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  tiers?: AgentModelPriceTier[];
}

export interface AgentModelPriceTable {
  source: string;
  generatedAt: string;
  models: Record<string, AgentModelPrice>;
}

/** Token counts of one model call. `cacheWrite1h` is the part of `cacheWrite` written with a one hour lifetime. */
export interface AgentUsageCallTokens {
  uncachedInput: number;
  cachedInput: number;
  cacheWrite: number;
  cacheWrite1h: number;
  output: number;
}

export interface AgentUsageCallCost {
  costUsd: number;
  costByType: AgentUsageCost;
  cacheSavingsUsd: number;
  costSource: AgentUsageCostSource;
}

const DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

function withoutContextSuffix(model: string): string {
  if (!model.endsWith("]")) return model;
  const open = model.lastIndexOf("[");
  return open === -1 ? model : model.slice(0, open);
}

/**
 * Price table keys to try for a model id, most specific first. `extraKeys`
 * come from the reader, for example a gateway prefix the CLI does not record.
 * A context suffix such as `[1m]` and a release date are dropped in later keys.
 */
export function agentModelPriceKeys(model: string, extraKeys: readonly string[] = []): string[] {
  const lower = withoutContextSuffix(model.toLowerCase());
  const keys = [...extraKeys, model, lower, lower.replace(DATE_SUFFIX, "")];
  const lastSegment = lower.split("/").at(-1);
  if (lastSegment !== undefined && lastSegment !== lower) {
    keys.push(lastSegment, lastSegment.replace(DATE_SUFFIX, ""));
  }
  return [...new Set(keys)];
}

export function findAgentModelPrice(
  table: AgentModelPriceTable,
  keys: readonly string[],
): AgentModelPrice | undefined {
  for (const key of keys) {
    if (Object.hasOwn(table.models, key)) return table.models[key];
  }
  return undefined;
}

function baseRates(price: AgentModelPrice) {
  const cacheWrite = price.cacheWrite ?? price.input;
  return {
    input: price.input,
    output: price.output,
    cacheRead: price.cacheRead ?? price.input,
    cacheWrite,
    cacheWrite1h: price.cacheWrite1h ?? cacheWrite,
  };
}

function ratesFor(price: AgentModelPrice, promptTokens: number) {
  const base = baseRates(price);
  const tier = price.tiers?.find((candidate) => promptTokens > candidate.thresholdTokens);
  if (tier === undefined) return base;
  const scale = price.input > 0 ? tier.input / price.input : 1;
  return {
    input: tier.input,
    output: tier.output,
    cacheRead: tier.cacheRead ?? base.cacheRead * scale,
    cacheWrite: tier.cacheWrite ?? base.cacheWrite * scale,
    cacheWrite1h: tier.cacheWrite1h ?? base.cacheWrite1h * scale,
  };
}

const ZERO_COST: AgentUsageCost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

/**
 * Prices one model call at list rates. A cost the provider recorded wins over
 * the list price; the list split by type and the cache savings are scaled to
 * it. With no list price a recorded cost has no split, so `costByType` stays zero.
 */
export function priceAgentUsageCall(
  tokens: AgentUsageCallTokens,
  price: AgentModelPrice | undefined,
  reportedCostUsd: number | null,
): AgentUsageCallCost {
  if (price === undefined) {
    if (reportedCostUsd !== null) {
      return { costUsd: reportedCostUsd, costByType: ZERO_COST, cacheSavingsUsd: 0, costSource: "provider_reported" };
    }
    return { costUsd: 0, costByType: ZERO_COST, cacheSavingsUsd: 0, costSource: "unpriced" };
  }

  const rates = ratesFor(price, tokens.uncachedInput + tokens.cachedInput + tokens.cacheWrite);
  const cacheWrite1h = Math.min(tokens.cacheWrite1h, tokens.cacheWrite);
  const listCost: AgentUsageCost = {
    input: tokens.uncachedInput * rates.input,
    cacheRead: tokens.cachedInput * rates.cacheRead,
    cacheWrite: (tokens.cacheWrite - cacheWrite1h) * rates.cacheWrite + cacheWrite1h * rates.cacheWrite1h,
    output: tokens.output * rates.output,
  };
  const listTotal = listCost.input + listCost.cacheRead + listCost.cacheWrite + listCost.output;
  const cacheSavingsUsd = tokens.cachedInput * (rates.input - rates.cacheRead);

  if (reportedCostUsd === null) {
    return { costUsd: listTotal, costByType: listCost, cacheSavingsUsd, costSource: "price_list" };
  }
  const scale = listTotal > 0 ? reportedCostUsd / listTotal : 0;
  const costByType: AgentUsageCost = {
    input: listCost.input * scale,
    cacheRead: listCost.cacheRead * scale,
    cacheWrite: listCost.cacheWrite * scale,
    output: listCost.output * scale,
  };
  return { costUsd: reportedCostUsd, costByType, cacheSavingsUsd: cacheSavingsUsd * scale, costSource: "provider_reported" };
}
