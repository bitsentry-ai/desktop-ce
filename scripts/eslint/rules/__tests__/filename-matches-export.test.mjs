import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { filenameMatchesExportRule } from "../filename-matches-export.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({ languageOptions: { parser: tseslint.parser } });

ruleTester.run("filename-matches-export", filenameMatchesExportRule, {
  valid: [
    { code: "export function workerAuth() {}", filename: "/src/worker-auth.guard.ts" },
    { code: "export default function LessonsLearnedDialog() {}", filename: "/src/LessonsLearnedDialog.tsx" },
    { code: "export const parse_input = () => input;", filename: "/src/parse-input.ts" },
    { code: "export type Mode = 'a'; export function parseInput() {}", filename: "/src/parse-input.ts" },
    { code: "export function first() {} export const second = 2;", filename: "/src/other.ts" },
    { code: "export function mismatched() {}", filename: "/src/index.ts" },
    { code: "export * from './other';", filename: "/src/reexports.ts" },
    { code: "export const answer = 42;", filename: "/src/other.ts" },
  ],
  invalid: [
    {
      code: "export function loadConfig() {}",
      filename: "/src/config.ts",
      errors: [{ messageId: "mismatch", data: { name: "loadConfig", file: "config" } }],
    },
    {
      code: "export const workerAuth = async () => true;",
      filename: "/src/worker-permissions.guard.ts",
      errors: [{ messageId: "mismatch", data: { name: "workerAuth", file: "worker-permissions" } }],
    },
    {
      code: "export default function ResultsPanel() {}",
      filename: "/src/ResultList.tsx",
      errors: [{ messageId: "mismatch", data: { name: "ResultsPanel", file: "ResultList" } }],
    },
  ],
});
