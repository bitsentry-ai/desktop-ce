import { describe, expect, it } from "vitest";
import {
  agentModelPriceKeys,
  findAgentModelPrice,
  priceAgentUsageCall,
  type AgentModelPrice,
  type AgentModelPriceTable,
} from "../src/features/agent-usage/agent-usage-pricing";

const MTOK = 1 / 1_000_000;

const SONNET: AgentModelPrice = {
  input: 3 * MTOK,
  output: 15 * MTOK,
  cacheRead: 0.3 * MTOK,
  cacheWrite: 3.75 * MTOK,
  cacheWrite1h: 6 * MTOK,
};

const TOKENS = { uncachedInput: 1_000, cachedInput: 2_000, cacheWrite: 500, cacheWrite1h: 100, output: 300 };

describe("priceAgentUsageCall", () => {
  it("prices each token type at its list rate, with one hour cache writes at their own rate", () => {
    const cost = priceAgentUsageCall(TOKENS, SONNET, null);

    expect(cost.costSource).toBe("price_list");
    expect(cost.costByType.input).toBeCloseTo(1_000 * 3 * MTOK, 12);
    expect(cost.costByType.cacheRead).toBeCloseTo(2_000 * 0.3 * MTOK, 12);
    expect(cost.costByType.cacheWrite).toBeCloseTo((400 * 3.75 + 100 * 6) * MTOK, 12);
    expect(cost.costByType.output).toBeCloseTo(300 * 15 * MTOK, 12);
    expect(cost.costUsd).toBeCloseTo((3_000 + 600 + 2_100 + 4_500) * MTOK, 12);
  });

  it("counts savings as cached tokens times the gap between the input and cache read rates", () => {
    const cost = priceAgentUsageCall(TOKENS, SONNET, null);

    expect(cost.cacheSavingsUsd).toBeCloseTo(2_000 * (3 - 0.3) * MTOK, 12);
  });

  it("charges cache reads and writes at the input rate when the model lists no cache rates", () => {
    const cost = priceAgentUsageCall(TOKENS, { input: 2 * MTOK, output: 8 * MTOK }, null);

    expect(cost.costByType.cacheRead).toBeCloseTo(2_000 * 2 * MTOK, 12);
    expect(cost.costByType.cacheWrite).toBeCloseTo(500 * 2 * MTOK, 12);
    expect(cost.cacheSavingsUsd).toBe(0);
  });

  it("uses the higher tier once the prompt is over its threshold", () => {
    const tiered: AgentModelPrice = {
      ...SONNET,
      tiers: [{ thresholdTokens: 3_000, input: 6 * MTOK, output: 22.5 * MTOK }],
    };

    const below = priceAgentUsageCall({ ...TOKENS, cacheWrite: 0, cacheWrite1h: 0 }, tiered, null);
    const above = priceAgentUsageCall(TOKENS, tiered, null);

    expect(below.costByType.input).toBeCloseTo(1_000 * 3 * MTOK, 12);
    expect(above.costByType.input).toBeCloseTo(1_000 * 6 * MTOK, 12);
    expect(above.costByType.output).toBeCloseTo(300 * 22.5 * MTOK, 12);
  });

  it("scales cache rates a tier leaves out by the tier's input rate, one hour writes included", () => {
    const tiered: AgentModelPrice = {
      input: MTOK,
      output: 5 * MTOK,
      cacheRead: 0.1 * MTOK,
      cacheWrite: 1.25 * MTOK,
      cacheWrite1h: 2 * MTOK,
      tiers: [{ thresholdTokens: 1_000, input: 5 * MTOK, output: 25 * MTOK }],
    };

    const cost = priceAgentUsageCall(TOKENS, tiered, null);

    expect(cost.costByType.cacheRead).toBeCloseTo(2_000 * 0.5 * MTOK, 12);
    expect(cost.costByType.cacheWrite).toBeCloseTo((400 * 6.25 + 100 * 10) * MTOK, 12);
  });

  it("uses a tier's own cache rates, and the highest tier the prompt passes", () => {
    const tiered: AgentModelPrice = {
      ...SONNET,
      tiers: [
        { thresholdTokens: 3_000, input: 9 * MTOK, output: 30 * MTOK, cacheRead: 0.9 * MTOK, cacheWrite: 11 * MTOK, cacheWrite1h: 18 * MTOK },
        { thresholdTokens: 1_000, input: 6 * MTOK, output: 22.5 * MTOK },
      ],
    };

    const cost = priceAgentUsageCall(TOKENS, tiered, null);

    expect(cost.costByType.input).toBeCloseTo(1_000 * 9 * MTOK, 12);
    expect(cost.costByType.cacheRead).toBeCloseTo(2_000 * 0.9 * MTOK, 12);
    expect(cost.costByType.cacheWrite).toBeCloseTo((400 * 11 + 100 * 18) * MTOK, 12);
  });

  it("reports an unpriced model with no cost rather than a guess", () => {
    const cost = priceAgentUsageCall(TOKENS, undefined, null);

    expect(cost).toEqual({
      costUsd: 0,
      costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      cacheSavingsUsd: 0,
      costSource: "unpriced",
    });
  });

  it("keeps the cost the provider recorded and scales the list split to it", () => {
    const cost = priceAgentUsageCall(TOKENS, SONNET, 0.5);
    const split = cost.costByType.input + cost.costByType.cacheRead + cost.costByType.cacheWrite + cost.costByType.output;

    expect(cost.costSource).toBe("provider_reported");
    expect(cost.costUsd).toBe(0.5);
    expect(split).toBeCloseTo(0.5, 12);
  });

  it("keeps a recorded cost for a model with no list price, with no split by type", () => {
    const cost = priceAgentUsageCall(TOKENS, undefined, 0.25);

    expect(cost.costSource).toBe("provider_reported");
    expect(cost.costUsd).toBe(0.25);
    expect(cost.costByType).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  });

  it("keeps a recorded zero cost for a free model", () => {
    const cost = priceAgentUsageCall(TOKENS, SONNET, 0);

    expect(cost.costUsd).toBe(0);
    expect(cost.costSource).toBe("provider_reported");
  });

  it("scales cache savings to the cost the provider recorded, so a free call saves nothing", () => {
    const list = priceAgentUsageCall(TOKENS, SONNET, null);
    const half = priceAgentUsageCall(TOKENS, SONNET, list.costUsd / 2);

    expect(priceAgentUsageCall(TOKENS, SONNET, 0).cacheSavingsUsd).toBe(0);
    expect(half.cacheSavingsUsd).toBeCloseTo(list.cacheSavingsUsd / 2, 12);
  });
});

describe("agent model price lookup", () => {
  const table: AgentModelPriceTable = {
    source: "test",
    generatedAt: "2026-01-01T00:00:00.000Z",
    models: { "claude-sonnet-4-5": SONNET, "opencode_go/kimi-k2": { input: MTOK, output: MTOK } },
  };

  it("finds a model recorded with a date suffix or a provider prefix", () => {
    expect(findAgentModelPrice(table, agentModelPriceKeys("claude-sonnet-4-5-20250929"))).toBe(SONNET);
    expect(findAgentModelPrice(table, agentModelPriceKeys("anthropic/Claude-Sonnet-4-5"))).toBe(SONNET);
  });

  it("finds a model recorded with a context suffix or an OpenAI date suffix", () => {
    const withGpt: AgentModelPriceTable = { ...table, models: { ...table.models, "gpt-5.4": { input: MTOK, output: MTOK } } };

    expect(findAgentModelPrice(table, agentModelPriceKeys("claude-sonnet-4-5[1m]"))).toBe(SONNET);
    expect(findAgentModelPrice(table, agentModelPriceKeys("claude-sonnet-4-5-20250929[1m]"))).toBe(SONNET);
    expect(findAgentModelPrice(withGpt, agentModelPriceKeys("gpt-5.4-2026-03-05"))).toEqual({ input: MTOK, output: MTOK });
  });

  it("tries the reader's extra keys first", () => {
    const keys = agentModelPriceKeys("opencode-go/kimi-k2", ["opencode_go/kimi-k2"]);

    expect(keys[0]).toBe("opencode_go/kimi-k2");
    expect(findAgentModelPrice(table, keys)).toEqual({ input: MTOK, output: MTOK });
  });

  it("does not match keys inherited from Object.prototype", () => {
    expect(findAgentModelPrice(table, agentModelPriceKeys("constructor"))).toBeUndefined();
  });
});
