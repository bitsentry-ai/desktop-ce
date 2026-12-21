import { describe, expect, it } from "vitest";
import { matchesSearch } from "@bitsentry-ce/components/page/matches-search";

describe("matchesSearch", () => {
  it("matches everything for an empty or blank query", () => {
    expect(matchesSearch("", ["Disk full"])).toBe(true);
    expect(matchesSearch("   ", [null])).toBe(true);
  });

  it("ignores case and looks in every text of the row", () => {
    expect(matchesSearch("DISK", ["Disk full on db-1", null])).toBe(true);
    expect(matchesSearch("vendor", ["Disk full", "Vendor fix pending"])).toBe(
      true,
    );
  });

  it("needs every typed word, in any order and from any text", () => {
    expect(matchesSearch("db-1 disk", ["Disk full on db-1"])).toBe(true);
    expect(
      matchesSearch("disk pending", ["Disk full", "Vendor fix pending"]),
    ).toBe(true);
    expect(matchesSearch("disk nginx", ["Disk full on db-1"])).toBe(false);
  });

  it("does not match a row with no text", () => {
    expect(matchesSearch("disk", [null, undefined])).toBe(false);
  });
});
