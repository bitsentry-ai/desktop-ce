import assert from "node:assert/strict";
import { test } from "node:test";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { qualityPlugin } from "../../quality-plugin.mjs";

function ruleHits(code) {
  const linter = new Linter();
  const messages = linter.verify(code, [
    {
      files: ["**/*.ts"],
      languageOptions: { parser: tseslint.parser },
      plugins: { quality: qualityPlugin },
      rules: { "quality/no-unsafe-dictionary-type": "error" },
    },
  ], "check.ts");
  return messages.length;
}

test("a type guard may narrow to an open dictionary", () => {
  assert.equal(
    ruleHits("export function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object'; }"),
    0,
  );
});

test("a parameter typed as an open dictionary is reported", () => {
  assert.equal(ruleHits("export function send(payload: Record<string, unknown>) { return payload; }"), 1);
});
