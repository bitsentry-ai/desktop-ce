import { describe, expect, it } from "vitest";
import {
  AgentUsageBucketClock,
  agentUsageWindow,
  assertAgentUsageTimeZone,
} from "../src/features/agent-usage/agent-usage-time-buckets";

const at = (iso: string): number => Date.parse(iso);
const iso = (ms: number): string => new Date(ms).toISOString();

describe("AgentUsageBucketClock", () => {
  it("starts each hour at its own local hour where the clocks move by 30 or 45 minutes", () => {
    const chatham = new AgentUsageBucketClock("Pacific/Chatham");
    const lordHowe = new AgentUsageBucketClock("Australia/Lord_Howe");

    expect(iso(chatham.bucketStart(at("2026-04-04T13:50:00Z"), "hour"))).toBe("2026-04-04T13:15:00.000Z");
    expect(iso(chatham.bucketStart(at("2026-04-04T14:00:00Z"), "hour"))).toBe("2026-04-04T14:00:00.000Z");
    expect(iso(chatham.bucketStart(at("2026-04-04T14:10:00Z"), "hour"))).toBe("2026-04-04T14:00:00.000Z");
    expect(iso(chatham.bucketStart(at("2026-04-04T14:20:00Z"), "hour"))).toBe("2026-04-04T14:15:00.000Z");
    expect(iso(lordHowe.bucketStart(at("2026-10-03T15:30:00Z"), "hour"))).toBe("2026-10-03T15:30:00.000Z");
    expect(iso(lordHowe.bucketStart(at("2026-10-03T15:20:00Z"), "hour"))).toBe("2026-10-03T14:30:00.000Z");
  });

  it("starts New York days at local midnight on both sides of spring forward", () => {
    const clock = new AgentUsageBucketClock("America/New_York");

    expect(iso(clock.startOfLocalDate(2026, 3, 8))).toBe("2026-03-08T05:00:00.000Z");
    expect(iso(clock.startOfLocalDate(2026, 3, 9))).toBe("2026-03-09T04:00:00.000Z");
    expect(iso(clock.bucketStart(at("2026-03-08T23:00:00Z"), "day"))).toBe("2026-03-08T05:00:00.000Z");
  });

  it("keeps the repeated New York hour after fall back as two hourly buckets in one day", () => {
    const clock = new AgentUsageBucketClock("America/New_York");
    const firstPass = at("2026-11-01T05:30:00Z");
    const secondPass = at("2026-11-01T06:30:00Z");

    expect(iso(clock.bucketStart(firstPass, "hour"))).toBe("2026-11-01T05:00:00.000Z");
    expect(iso(clock.bucketStart(secondPass, "hour"))).toBe("2026-11-01T06:00:00.000Z");
    expect(iso(clock.bucketStart(firstPass, "day"))).toBe("2026-11-01T04:00:00.000Z");
    expect(iso(clock.bucketStart(secondPass, "day"))).toBe("2026-11-01T04:00:00.000Z");
    expect(iso(clock.startOfLocalDate(2026, 11, 2))).toBe("2026-11-02T05:00:00.000Z");
  });

  it("starts a Santiago day at 01:00 when the clocks skip midnight", () => {
    const clock = new AgentUsageBucketClock("America/Santiago");

    expect(iso(clock.startOfLocalDate(2026, 9, 6))).toBe("2026-09-06T04:00:00.000Z");
    expect(iso(clock.startOfLocalDate(2026, 9, 7))).toBe("2026-09-07T03:00:00.000Z");
    expect(iso(clock.bucketStart(at("2026-09-06T12:00:00Z"), "day"))).toBe("2026-09-06T04:00:00.000Z");
  });

  it("starts a Santiago day at its first midnight when the clocks repeat an hour before it", () => {
    const clock = new AgentUsageBucketClock("America/Santiago");

    expect(iso(clock.startOfLocalDate(2026, 4, 4))).toBe("2026-04-04T03:00:00.000Z");
    expect(iso(clock.startOfLocalDate(2026, 4, 5))).toBe("2026-04-05T04:00:00.000Z");
    expect(iso(clock.bucketStart(at("2026-04-05T03:30:00Z"), "day"))).toBe("2026-04-04T03:00:00.000Z");
  });

  it("buckets half-hour offsets on the local hour", () => {
    const clock = new AgentUsageBucketClock("Asia/Kolkata");

    expect(iso(clock.bucketStart(at("2026-01-15T10:45:00Z"), "hour"))).toBe("2026-01-15T10:30:00.000Z");
    expect(iso(clock.bucketStart(at("2026-01-15T10:45:00Z"), "day"))).toBe("2026-01-14T18:30:00.000Z");
  });
});

describe("agentUsageWindow", () => {
  it("covers the current local hour and the 23 before it for 24h", () => {
    const clock = new AgentUsageBucketClock("Asia/Kolkata");
    const now = at("2026-01-15T10:45:00Z");

    expect(agentUsageWindow("24h", clock, now)).toEqual({
      resolution: "hour",
      sinceMs: at("2026-01-14T11:30:00Z"),
      untilMs: now,
    });
  });

  it("covers today and the six local days before it for 7d, across a DST change", () => {
    const clock = new AgentUsageBucketClock("America/New_York");
    const now = at("2026-03-10T12:00:00Z");

    expect(agentUsageWindow("7d", clock, now)).toEqual({
      resolution: "day",
      sinceMs: at("2026-03-04T05:00:00Z"),
      untilMs: now,
    });
  });

  it("counts 90 local days back across a year end", () => {
    const clock = new AgentUsageBucketClock("UTC");

    expect(iso(agentUsageWindow("90d", clock, at("2026-02-15T08:00:00Z")).sinceMs)).toBe("2025-11-18T00:00:00.000Z");
  });
});

describe("assertAgentUsageTimeZone", () => {
  it("accepts an IANA zone and refuses a made-up one", () => {
    expect(() => {
      assertAgentUsageTimeZone("Europe/Paris");
    }).not.toThrow();
    expect(() => {
      assertAgentUsageTimeZone("Mars/Olympus_Mons");
    }).toThrow(RangeError);
  });
});
