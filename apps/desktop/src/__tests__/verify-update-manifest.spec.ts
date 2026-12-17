import { describe, expect, it } from "vitest";

import { validateUpdateManifest } from "../../scripts/verify-update-manifest";

const RELEASE =
  "https://github.com/bitsentry-ai/desktop-ce/releases/download/desktop-ce-v0.2.0";
const DMG = "bitsentry-desktop-ce-0.2.0-macos-aarch64.dmg";
const ZIP = "bitsentry-desktop-ce-0.2.0-macos-aarch64.zip";
const LOCAL = new Set([DMG, ZIP]);

function feed(...urls: string[]): string {
  const files = urls.map((url) => `  - url: ${url}\n    sha512: x\n    size: 1`).join("\n");
  return `version: 0.2.0\nfiles:\n${files}\npath: ${urls[0]}\nsha512: x\n`;
}

describe("validateUpdateManifest with a GitHub release download prefix", () => {
  it("accepts a feed whose files sit directly in the release", () => {
    expect(
      validateUpdateManifest(feed(`${RELEASE}/${ZIP}`, `${RELEASE}/${DMG}`), LOCAL, RELEASE),
    ).toEqual([ZIP, DMG]);
  });

  it("refuses a file from another release", () => {
    const other = RELEASE.replace("v0.2.0", "v0.1.0");
    expect(() => validateUpdateManifest(feed(`${other}/${ZIP}`), LOCAL, RELEASE)).toThrow(
      /is not a file directly under/,
    );
  });

  it("refuses a relative path when the release prefix is required", () => {
    expect(() => validateUpdateManifest(feed(`abc/${ZIP}`), LOCAL, RELEASE)).toThrow(
      /is not a file directly under/,
    );
  });

  it("refuses a file the build did not produce", () => {
    expect(() =>
      validateUpdateManifest(
        feed(`${RELEASE}/bitsentry-desktop-ce-0.2.0-macos-x86_64.zip`),
        LOCAL,
        RELEASE,
      ),
    ).toThrow(/missing local artifacts/);
  });

  it("still refuses an absolute URL when only a folder prefix is required", () => {
    expect(() => validateUpdateManifest(feed(`${RELEASE}/${ZIP}`), LOCAL, "abc")).toThrow(
      /invalid relative artifact path/,
    );
  });
});
