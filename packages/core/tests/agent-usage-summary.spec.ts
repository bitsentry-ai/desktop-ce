import { describe, expect, it } from "vitest";
import type { AgentModelPriceTable } from "../src/features/agent-usage/agent-usage-pricing";
import {
  aggregateAgentUsage,
  dedupeAgentUsageRecords,
  type AgentUsageRecord,
} from "../src/features/agent-usage/agent-usage-summary";
import { AgentUsageBucketClock, agentUsageWindow } from "../src/features/agent-usage/agent-usage-time-buckets";

const MTOK = 1 / 1_000_000;
const PRICES: AgentModelPriceTable = {
  source: "test",
  generatedAt: "2026-01-01T00:00:00.000Z",
  models: { "gpt-5": { input: 1.25 * MTOK, output: 10 * MTOK, cacheRead: 0.125 * MTOK } },
};

function record(overrides: Partial<AgentUsageRecord>): AgentUsageRecord {
  return {
    provider: "codex",
    timestampMs: Date.parse("2026-03-10T15:00:00Z"),
    model: "gpt-5",
    sessionId: "session-a",
    dedupeKey: null,
    reportedCostUsd: null,
    uncachedInput: 100,
    cachedInput: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output: 10,
    ...overrides,
  };
}

describe("dedupeAgentUsageRecords", () => {
  it("counts copies of one call once, keeping the largest count on each channel", () => {
    const deduped = dedupeAgentUsageRecords([
      record({ dedupeKey: "k", output: 5, timestampMs: 2_000 }),
      record({ dedupeKey: "k", output: 40, cachedInput: 7, timestampMs: 1_000 }),
      record({ dedupeKey: "other" }),
    ]);

    expect(deduped).toHaveLength(2);
    expect(deduped.find((entry) => entry.dedupeKey === "k")).toMatchObject({ output: 40, cachedInput: 7, timestampMs: 1_000 });
  });

  it("keeps every record that has no dedupe key", () => {
    expect(dedupeAgentUsageRecords([record({}), record({})])).toHaveLength(2);
  });
});

describe("aggregateAgentUsage", () => {
  const clock = new AgentUsageBucketClock("America/New_York");
  const window = agentUsageWindow("7d", clock, Date.parse("2026-03-10T20:00:00Z"));

  it("groups calls by local day, provider and model, and drops calls outside the window", () => {
    const result = aggregateAgentUsage({
      records: [
        record({ timestampMs: Date.parse("2026-03-10T15:00:00Z") }),
        record({ timestampMs: Date.parse("2026-03-10T16:00:00Z"), sessionId: "session-b" }),
        record({ timestampMs: Date.parse("2026-03-09T03:30:00Z") }),
        record({ timestampMs: Date.parse("2026-03-01T12:00:00Z") }),
      ],
      window,
      clock,
      prices: PRICES,
    });

    expect(result.buckets.map((bucket) => [bucket.start, bucket.records])).toEqual([
      ["2026-03-08T05:00:00.000Z", 1],
      ["2026-03-10T04:00:00.000Z", 2],
    ]);
    expect(result.sessionsByProvider.get("codex")).toBe(2);
    expect(result.buckets[1].tokens).toEqual({ uncachedInput: 200, cachedInput: 0, cacheWrite: 0, output: 20 });
    expect(result.buckets[1].costUsd).toBeCloseTo(2 * (100 * 1.25 + 10 * 10) * MTOK, 12);
  });

  it("lists models with no price and gives them no cost", () => {
    const result = aggregateAgentUsage({
      records: [record({ model: "mystery-model" })],
      window,
      clock,
      prices: PRICES,
    });

    expect(result.unpricedModels).toEqual(["mystery-model"]);
    expect(result.buckets[0]).toMatchObject({ costUsd: 0, costSource: "unpriced" });
  });

  it("marks a bucket provider_reported when any call in it has a recorded cost", () => {
    const result = aggregateAgentUsage({
      records: [record({}), record({ reportedCostUsd: 0.01 })],
      window,
      clock,
      prices: PRICES,
    });

    expect(result.buckets[0].costSource).toBe("provider_reported");
  });
});
