import { describe, expect, it } from "vitest";

import {
  planChannelPrune,
  readFeedVersionSegments,
  type ListedObject,
} from "../../scripts/prune-r2-channel";

const LIVE = "924ab4afe4f5719c7f26fa2e3dbd0f4527008072";
const OLD = "ba56f3ff070f2de17a14f3d7ef5e62f78fa190bf";
const NEWER_IN_FLIGHT = "0c0985d76f289fbc90204edcebfc94ee6d38d48a";
const DIR = "desktop/beta/main/macos/arm64";
const NOW = new Date("2026-12-17T00:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const LONG_AGO = new Date("2026-08-05T00:00:00Z");

const macFeed = `version: 0.1.0-beta.3
files:
  - url: ${LIVE}/bitsentry-desktop-pro-0.1.0-beta.3-macos-aarch64.zip
    sha512: abc
    size: 1
  - url: ${LIVE}/bitsentry-desktop-pro-0.1.0-beta.3-macos-aarch64.dmg
    sha512: def
    size: 2
path: ${LIVE}/bitsentry-desktop-pro-0.1.0-beta.3-macos-aarch64.zip
sha512: abc
releaseDate: '2026-08-05T00:00:00.000Z'
`;

function object(key: string, lastModified = LONG_AGO): ListedObject {
  return { key: `${DIR}/${key}`, lastModified };
}

describe("readFeedVersionSegments", () => {
  it("returns the one version folder a mac feed points to", () => {
    expect(readFeedVersionSegments(macFeed)).toEqual([LIVE]);
  });

  it("refuses a feed whose file sits next to the feed instead of in a version folder", () => {
    expect(() =>
      readFeedVersionSegments("version: 1.0.0\npath: app.exe\n"),
    ).toThrow(/not <version>\/<file>/);
  });

  it("refuses a feed that points to another host", () => {
    expect(() =>
      readFeedVersionSegments(
        "version: 1.0.0\npath: https://example.com/app.exe\n",
      ),
    ).toThrow(/Nothing was deleted/);
  });

  it("refuses a feed that lists no files", () => {
    expect(() => readFeedVersionSegments("version: 1.0.0\n")).toThrow(
      /lists no files/,
    );
  });
});

describe("planChannelPrune", () => {
  it("deletes replaced version folders and keeps the live one and the feed", () => {
    const plan = planChannelPrune({
      channelDir: DIR,
      keptSegments: [LIVE],
      objects: [
        object("latest-mac.yml"),
        object(`${LIVE}/a.dmg`),
        object(`${LIVE}/a.zip`),
        object(`${OLD}/b.dmg`),
        object(`${OLD}/b.dmg.blockmap`),
      ],
      now: NOW,
      graceMs: DAY_MS,
    });

    expect(plan.staleSegments).toEqual([OLD]);
    expect(plan.deleteKeys).toEqual([
      `${DIR}/${OLD}/b.dmg`,
      `${DIR}/${OLD}/b.dmg.blockmap`,
    ]);
  });

  it("keeps a folder written inside the grace period, because a parallel release may still be uploading", () => {
    const plan = planChannelPrune({
      channelDir: DIR,
      keptSegments: [LIVE],
      objects: [
        object(`${LIVE}/a.dmg`),
        object(`${NEWER_IN_FLIGHT}/c.dmg`, new Date(NOW.getTime() - 60_000)),
      ],
      now: NOW,
      graceMs: DAY_MS,
    });

    expect(plan.recentSegments).toEqual([NEWER_IN_FLIGHT]);
    expect(plan.deleteKeys).toEqual([]);
  });

  it("keeps the newest older builds when asked, and deletes the rest", () => {
    const nightly = "desktop-ce/nightly";
    const at = (day: string) => new Date(`2026-11-${day}T03:00:00Z`);
    const plan = planChannelPrune({
      channelDir: nightly,
      keptSegments: ["20261103"],
      keepNewest: 2,
      objects: [
        { key: `${nightly}/20261103/t3/a.dmg`, lastModified: at("03") },
        { key: `${nightly}/20261102/t2/a.dmg`, lastModified: at("02") },
        { key: `${nightly}/20261101/t1/a.dmg`, lastModified: at("01") },
        {
          key: `${nightly}/20261030/t0/a.dmg`,
          lastModified: new Date("2026-10-30T03:00:00Z"),
        },
        {
          key: `${nightly}/20261030/t0/latest-mac.yml`,
          lastModified: new Date("2026-10-30T03:00:00Z"),
        },
      ],
      now: NOW,
      graceMs: DAY_MS,
    });

    expect(plan.newestSegments).toEqual(["20261102", "20261101"]);
    expect(plan.deleteKeys).toEqual([
      `${nightly}/20261030/t0/a.dmg`,
      `${nightly}/20261030/t0/latest-mac.yml`,
    ]);
  });

  it("deletes nothing when the live feed points to a folder R2 does not have", () => {
    expect(() =>
      planChannelPrune({
        channelDir: DIR,
        keptSegments: [LIVE],
        objects: [object(`${OLD}/b.dmg`)],
        now: NOW,
        graceMs: DAY_MS,
      }),
    ).toThrow(/has no files under/);
  });

  it("deletes nothing when R2 lists an object outside the channel folder", () => {
    expect(() =>
      planChannelPrune({
        channelDir: DIR,
        keptSegments: [LIVE],
        objects: [
          object(`${LIVE}/a.dmg`),
          { key: "desktop/beta/main/macos/x64/x.dmg", lastModified: LONG_AGO },
        ],
        now: NOW,
        graceMs: DAY_MS,
      }),
    ).toThrow(/outside/);
  });
});
