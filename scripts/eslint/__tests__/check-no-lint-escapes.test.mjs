import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const check = fileURLToPath(new URL("../check-no-lint-escapes.mjs", import.meta.url));
const git = process.platform === "win32" ? "git.exe" : "/usr/bin/git";

test("lint reports each escape in owned files and accepts directive text in literals", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "lint-escapes-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync(git, ["init", "--quiet"], { cwd });
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), content);
  };
  const run = () => spawnSync(process.execPath, [check], { cwd, encoding: "utf8" });
  write("fixture.ts", 'const example = "// eslint-disable-next-line";');
  write("view.tsx", "const view = <div>/* eslint-disable */</div>;");
  write("packages/electron-trpc/nested.ts", "// eslint-disable");
  execFileSync(git, ["init", "--quiet", "packages/electron-trpc"], { cwd });
  assert.equal(run().status, 0);
  const escapes = {
    "lib/eslint-suppressions.json": "{}",
    "lib/package.json": '{"scripts":{"lint":"eslint --suppress-all"}}',
    ".github/workflows/test.yaml": "run: eslint --suppress-rule example",
    "lefthook.yml": "run: eslint --prune-suppressions",
    "inline.ts": "// eslint-disable-next-line",
    "config.mjs": "/* eslint semi: off */",
    "view.tsx": "const view = <div>{/* globals example */}</div>;",
    "names.js": "/* exported example */",
    "plain.cts": "// eslint-enable",
  };
  for (const [file, content] of Object.entries(escapes)) write(file, content);
  execFileSync(git, ["add", "--", "lib"], { cwd });
  const result = run();
  assert.equal(result.status, 1);
  for (const file of Object.keys(escapes)) assert.ok(result.stderr.includes(file + ":"), result.stderr);
});
