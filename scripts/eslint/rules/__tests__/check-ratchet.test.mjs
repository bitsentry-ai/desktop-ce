import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const checkRatchet = fileURLToPath(new URL("../../check-ratchet.mjs", import.meta.url));

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function write(cwd, path, contents) {
  const destination = join(cwd, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, contents);
}

function createFixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-ce-ratchet-"));
  t.after(() => { rmSync(cwd, { recursive: true, force: true }); });
  git(cwd, ["init", "--quiet"]);
  git(cwd, ["config", "user.email", "tests@example.com"]);
  git(cwd, ["config", "user.name", "Ratchet tests"]);
  write(cwd, "eslint-suppressions.json", "{}\n");
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "--quiet", "-m", "test fixture"]);
  return { cwd, base: git(cwd, ["rev-parse", "HEAD"]) };
}

function runRatchet(cwd, base) {
  return spawnSync(process.execPath, [checkRatchet, "--base", base], {
    cwd,
    encoding: "utf8",
  });
}

function addSuppression(cwd) {
  write(
    cwd,
    "eslint-suppressions.json",
    `${JSON.stringify({
      "packages/example/src/example.ts": {
        "local/package-only": { count: 1 },
      },
    }, null, 2)}\n`,
  );
}

test("accepts a new rule enabled only in a package eslint config", (t) => {
  const { cwd, base } = createFixture(t);
  write(
    cwd,
    "packages/example/eslint.config.mjs",
    "export default [{ rules: { \"local/package-only\": \"error\" } }];\n",
  );
  addSuppression(cwd);
  git(cwd, ["add", "."]);

  const result = runRatchet(cwd, base);

  assert.equal(result.status, 0, result.stderr);
});

test("rejects a first suppression when only a rule test names the rule", (t) => {
  const { cwd, base } = createFixture(t);
  write(
    cwd,
    "scripts/eslint/rules/__tests__/package-only.test.mjs",
    "const rule = \"local/package-only\";\nvoid rule;\n",
  );
  addSuppression(cwd);
  git(cwd, ["add", "."]);

  const result = runRatchet(cwd, base);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /local\/package-only is a new entry/);
});
