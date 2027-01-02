import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { protectedChanges } from "../protected-changes.mjs";

describe("protectedChanges", () => {
  it("passes ordinary source, docs and test additions", () => {
    assert.deepEqual(
      protectedChanges([
        { filename: "packages/core/src/features/runbooks/runbook.service.ts", status: "modified" },
        { filename: "packages/core/src/features/runbooks/runbook.service.spec.ts", status: "added" },
        { filename: "docs/architecture/overview.md", status: "modified" },
        { filename: "apps/desktop/package.json", status: "modified" },
      ]),
      [],
    );
  });

  it("flags lint configuration and lint rule edits", () => {
    assert.deepEqual(
      protectedChanges([
        { filename: "eslint.config.mjs", status: "modified" },
        { filename: "scripts/eslint/create-config.mjs", status: "modified" },
      ]),
      ["modified: eslint.config.mjs", "modified: scripts/eslint/create-config.mjs"],
    );
  });

  it("flags workflows, actions, git hooks, the root manifest, tsconfigs and test runner configs", () => {
    assert.deepEqual(
      protectedChanges([
        { filename: ".github/actions/init-submodules/action.yml", status: "added" },
        { filename: ".github/workflows/dashboard-quality.yml", status: "modified" },
        { filename: ".github/scripts/plan.mjs", status: "modified" },
        { filename: "lefthook.yml", status: "modified" },
        { filename: "package.json", status: "modified" },
        { filename: "packages/core/tsconfig.json", status: "modified" },
        { filename: "apps/desktop/vitest.config.ts", status: "modified" },
        { filename: "packages/components/vitest.workspace.ts", status: "added" },
      ]).length,
      8,
    );
  });

  it("flags edits to the guard itself", () => {
    assert.deepEqual(protectedChanges([{ filename: "scripts/eslint/protected-changes.mjs", status: "modified" }]), [
      "modified: scripts/eslint/protected-changes.mjs",
    ]);
  });

  it("flags a deleted test file and a test renamed into a non-test file", () => {
    assert.deepEqual(
      protectedChanges([
        { filename: "apps/desktop/src/main/agent.service.spec.ts", status: "removed" },
        {
          filename: "packages/components/src/hooks/useThing.ts",
          previous_filename: "packages/components/src/hooks/useThing.test.ts",
          status: "renamed",
        },
      ]),
      ["test removed: apps/desktop/src/main/agent.service.spec.ts", "test removed: packages/components/src/hooks/useThing.test.ts"],
    );
  });

  it("allows moving a test file to another test path", () => {
    assert.deepEqual(
      protectedChanges([
        {
          filename: "packages/core/src/features/tickets/ticket.service.spec.ts",
          previous_filename: "packages/core/src/features/incidents/ticket.service.spec.ts",
          status: "renamed",
        },
      ]),
      [],
    );
  });

  it("flags moving a check file away", () => {
    assert.deepEqual(
      protectedChanges([{ filename: "docs/old-eslint.config.mjs", previous_filename: "eslint.config.mjs", status: "renamed" }]),
      ["renamed: eslint.config.mjs -> docs/old-eslint.config.mjs"],
    );
  });

  it("ignores the submodules, which run their own guard", () => {
    assert.deepEqual(protectedChanges([{ filename: "packages/connectors/github/eslint.config.mjs", status: "modified" }]), []);
  });
});
