import { describe, expect, it } from "vitest";
import {
  groupByRecency,
  recencyGroup,
} from "@bitsentry-ce/components/page/group-by-recency";

const NOW = new Date(2026, 11, 9, 15, 30);

function daysAgo(days: number, hour = 9): string {
  return new Date(2026, 11, 9 - days, hour, 0).toISOString();
}

describe("recencyGroup", () => {
  it("counts calendar days, not 24 hour spans", () => {
    expect(recencyGroup(daysAgo(0, 0), NOW)).toBe("today");
    expect(recencyGroup(daysAgo(1, 23), NOW)).toBe("yesterday");
  });

  it("puts two to six days ago in the week and up to twenty nine in the month", () => {
    expect(recencyGroup(daysAgo(2), NOW)).toBe("week");
    expect(recencyGroup(daysAgo(6), NOW)).toBe("week");
    expect(recencyGroup(daysAgo(7), NOW)).toBe("month");
    expect(recencyGroup(daysAgo(29), NOW)).toBe("month");
    expect(recencyGroup(daysAgo(30), NOW)).toBe("older");
  });

  it("treats a time ahead of the clock as today", () => {
    expect(recencyGroup(daysAgo(-1), NOW)).toBe("today");
  });

  it("puts a time it cannot read under older", () => {
    expect(recencyGroup("", NOW)).toBe("older");
    expect(recencyGroup("not a date", NOW)).toBe("older");
  });
});

describe("groupByRecency", () => {
  it("keeps the row order and names each heading once", () => {
    const rows = [
      { id: "a", at: daysAgo(0) },
      { id: "b", at: daysAgo(0, 1) },
      { id: "c", at: daysAgo(3) },
      { id: "d", at: daysAgo(45) },
      { id: "e", at: "" },
    ];

    const groups = groupByRecency(rows, (row) => row.at, NOW);

    expect(
      groups.map((group) => [group.group, group.items.map((row) => row.id)]),
    ).toEqual([
      ["today", ["a", "b"]],
      ["week", ["c"]],
      ["older", ["d", "e"]],
    ]);
  });

  it("returns no headings for no rows", () => {
    expect(groupByRecency([], () => "", NOW)).toEqual([]);
  });
});
