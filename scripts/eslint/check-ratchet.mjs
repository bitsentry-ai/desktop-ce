import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const restrictedRulePattern = /^(?:local\/|quality\/|no-restricted-)/;
const directiveStart = /(\/\/|\/\*|^)[ \t]*eslint(-disable(?:-next-line|-line)?)?(?=[\s*]|$)/g;
const maxPrinted = 200;

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function isBaseline(value) {
  if (!isRecord(value)) return false;
  for (const rules of Object.values(value)) {
    if (!isRecord(rules)) return false;
    for (const suppression of Object.values(rules)) {
      if (!isRecord(suppression) || typeof suppression.count !== "number") return false;
    }
  }
  return true;
}

function parseBaseline(text, source) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    console.error(`${source} is malformed and could not be parsed.`);
    process.exit(1);
  }
  if (!isBaseline(value)) {
    console.error(`${source} is malformed; expected file and rule objects with numeric counts.`);
    process.exit(1);
  }
  return value;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isNewRule(rule, base, addedConfigLines) {
  for (const rules of Object.values(base)) {
    if (rule in rules) return false;
  }
  const name = new RegExp(`["'/]${escapeRegExp(rule.slice(rule.lastIndexOf("/") + 1))}["']`);
  return addedConfigLines.some((line) => name.test(line));
}

function directiveRules(isDisable, body) {
  const rules = [];
  for (const item of body.split(/\s--/)[0].split(",")) {
    let rule = item.trim();
    if (!isDisable) rule = rule.split(":")[0].trim();
    if (rule !== "") rules.push(rule);
  }
  return rules;
}

const baseIndex = process.argv.indexOf("--base");
let baseRef;
if (baseIndex !== -1) baseRef = process.argv[baseIndex + 1];
if (baseRef === undefined) {
  console.log("No base commit given, so the lint ratchet check was skipped.");
  process.exit(0);
}
let base;
try {
  base = git(["merge-base", baseRef, "HEAD"]).trim();
} catch {
  console.log(`Base commit ${baseRef} could not be found, so the lint ratchet check could not run.`);
  if (process.env.CI === "true") process.exit(1);
  process.exit(0);
}

let baseText;
try {
  baseText = git(["show", `${base}:eslint-suppressions.json`]);
} catch {
  baseText = "{}";
}
const originalBase = parseBaseline(baseText, `eslint-suppressions.json at ${baseRef}`);
let headText = "{}";
if (existsSync("eslint-suppressions.json")) headText = readFileSync("eslint-suppressions.json", "utf8");
const head = parseBaseline(headText, "eslint-suppressions.json in this branch");

const renames = new Map();
for (const line of git(["diff", "--name-status", "-M", "--diff-filter=R", base]).split("\n")) {
  const parts = line.split("\t");
  if (parts.length === 3 && parts[0].startsWith("R")) renames.set(parts[1], parts[2]);
}
const translatedBase = {};
for (const [file, rules] of Object.entries(originalBase)) {
  translatedBase[renames.get(file) ?? file] = rules;
}

const configDiff = git([
  "diff",
  base,
  "--",
  "scripts/eslint/create-config.mjs",
  "scripts/eslint/quality-plugin.mjs",
  ":(glob)**/eslint.config.ts",
  ":(glob)**/eslint.config.mjs",
  ":(glob)**/*.eslint.ts",
  ":(glob)**/*.eslint.mjs",
]);
const addedConfigLines = [];
for (const line of configDiff.split("\n")) {
  if (line.startsWith("+") && !line.startsWith("+++")) addedConfigLines.push(line);
}

const failures = [];
for (const [file, rules] of Object.entries(head)) {
  for (const [rule, suppression] of Object.entries(rules)) {
    if (isNewRule(rule, translatedBase, addedConfigLines)) continue;
    if (!(file in translatedBase) || !(rule in translatedBase[file])) {
      failures.push(`eslint-suppressions.json: ${file} ${rule} is a new entry`);
      continue;
    }
    const baseRules = translatedBase[file];
    if (suppression.count > baseRules[rule].count) {
      failures.push(`eslint-suppressions.json: ${file} ${rule} grew from ${baseRules[rule].count} to ${suppression.count}`);
    }
  }
}

const ratchetedRules = new Set();
for (const baseline of [translatedBase, head]) {
  for (const rules of Object.values(baseline)) {
    for (const rule of Object.keys(rules)) ratchetedRules.add(rule);
  }
}

let file = "";
let lineNumber = 0;
for (const line of git(["diff", "-U0", base, "--", "*.ts", "*.tsx", "*.mts", "*.cts"]).split("\n")) {
  if (line.startsWith("+++ ")) {
    file = line.slice(6);
    continue;
  }
  const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
  if (hunk) {
    lineNumber = Number(hunk[1]) - 1;
    continue;
  }
  if (!line.startsWith("+")) continue;
  lineNumber += 1;
  const text = line.slice(1);
  for (const directive of text.matchAll(directiveStart)) {
    const isDisable = directive[0].includes("eslint-disable");
    const bodyStart = directive.index + directive[0].length;
    let bodyEnd = text.length;
    if (directive[0].startsWith("/*")) {
      bodyEnd = text.indexOf("*/", bodyStart);
      if (bodyEnd === -1) {
        failures.push(`${file}:${lineNumber} adds an eslint directive that spans several lines; keep it on one line`);
        bodyEnd = text.length;
      }
    }
    const rules = directiveRules(isDisable, text.slice(bodyStart, bodyEnd));
    if (isDisable && rules.length === 0) {
      failures.push(`${file}:${lineNumber} adds an eslint-disable without naming rules on the same line`);
    }
    for (const rule of rules) {
      if (ratchetedRules.has(rule) || restrictedRulePattern.test(rule)) {
        failures.push(`${file}:${lineNumber} turns off ${rule} with an inline eslint comment`);
      }
    }
  }
}

if (failures.length === 0) {
  console.log("Lint baseline did not grow.");
  process.exit(0);
}
console.error(failures.slice(0, maxPrinted).join("\n"));
if (failures.length > maxPrinted) console.error(`...and ${failures.length - maxPrinted} more.`);
if (process.env.LINT_RATCHET_APPROVED === "true") {
  console.log("Approved with the lint-ratchet-approved label.");
  process.exit(0);
}
console.error(
  "The lint baseline only shrinks. Fix the new violations instead of suppressing them. If the increase is " +
    "deliberate, a human reviewer must approve it by adding the `lint-ratchet-approved` label to the pull request.",
);
process.exit(1);
