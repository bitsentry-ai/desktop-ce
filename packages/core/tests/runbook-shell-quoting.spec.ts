import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRequiredRunbookTemplate } from "../src/features/runbooks/resolver";

const SHELLS = ["/bin/sh", "/bin/bash", "/bin/dash"].filter((shell) => existsSync(shell));

const VALUES = [
  "$(touch ran)",
  "`touch ran`",
  "; touch ran;",
  "'; touch ran; '",
  "\\'; touch ran; #",
  '"; touch ran; "',
  "a\ntouch ran\nb",
  "$(touch ran)\\",
];

const TEMPLATES = [
  ["a second heredoc on one line", "cat <<A; cat <<B\none\nA\n{{x}}\nB"],
  ["a second heredoc after a quoted one", "cat <<'A'; cat <<B\none\nA\n{{x}}\nB\nprintf %s {{x}}"],
  ["a heredoc with an indented delimiter in its body", "cat <<A\n  A\n{{x}}\nA"],
  ["a heredoc with a space after the delimiter in its body", "cat <<A\nA \n{{x}}\nA\nprintf %s {{x}}"],
  ["a heredoc that strips tabs", "cat <<-A\n\t{{x}}\n\tA\nprintf %s {{x}}"],
  ["a heredoc with a punctuation delimiter", "cat <<!\n{{x}}\n!\nprintf %s {{x}}"],
  ["a heredoc with a partly quoted delimiter", 'cat <<"A"B\n{{x}}\nAB\nprintf %s {{x}}'],
  ["a heredoc line that ends like the delimiter", "cat <<A\n{{x}}A\n{{x}}\nA"],
  ["a command substitution in a heredoc", "cat <<A\n$(printf %s {{x}})\nA\nprintf %s {{x}}"],
  ["a backslash before a value in a heredoc", "cat <<A\n\\{{x}}\nA"],
  ["a heredoc whose delimiter continues the line before", "cat <<A\nfoo\\\nA\n{{x}}\nA\nprintf %s {{x}}"],
  ["text after an arithmetic shift", "n=$((1<<4))\nprintf %s {{x}}"],
] as const;

const BASH_TEMPLATES = [
  ["an ANSI-C string", "printf %s $'{{x}}'"],
  ["an ANSI-C string with an escaped quote", "printf %s $'it\\'s {{x}}' {{x}}"],
  ["an ANSI-C string with a backslash before the value", "printf %s $'\\{{x}}' {{x}}"],
  ["text after a here-string", 'cat <<<"$HOME"\nprintf %s {{x}}'],
] as const;

function run(shell: string, template: string, value: string) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "shell-quoting-"));
  try {
    const command = resolveRequiredRunbookTemplate(
      template,
      { params: { x: value } },
      { shellQuote: true, shellPlatform: "posix" },
    );
    const { stdout } = spawnSync(shell, ["-c", command], { cwd, encoding: "utf8" });
    return { stdout, valueRan: existsSync(path.join(cwd, "ran")) };
  } finally {
    rmSync(cwd, { recursive: true });
  }
}

describe.each(SHELLS)("shell quoting under %s", (shell) => {
  const readsBashSyntax = spawnSync(shell, ["-c", "printf %s $'\\101'"], { encoding: "utf8" }).stdout === "A";

  it.each(TEMPLATES)("keeps a value literal in %s", (_name, template) => {
    for (const value of VALUES) {
      const result = run(shell, template, value);
      expect({ value, ...result }).toEqual({ value, valueRan: false, stdout: expect.stringContaining(value) as string });
    }
  });

  it.each(BASH_TEMPLATES)("never runs a value in %s", (_name, template) => {
    for (const value of VALUES) {
      const result = run(shell, template, value);
      const isLiteral = !readsBashSyntax || result.stdout.includes(value);
      expect({ value, valueRan: result.valueRan, isLiteral }).toEqual({ value, valueRan: false, isLiteral: true });
    }
  });

  it("puts only whole numbers in arithmetic", () => {
    expect(run(shell, "printf %s $(({{x}} + 1))", "41").stdout).toBe("42");
    for (const value of VALUES) {
      expect(() => run(shell, "printf %s $(({{x}} + 1))", value)).toThrow("must be a whole number");
    }
  });

  it("refuses a value after a shift that dash reads as a heredoc", () => {
    expect(() => run(shell, "((n=1<<4))\nprintf %s {{x}}", "a")).toThrow("Use $((...)) instead");
  });

  it("refuses a value as the heredoc delimiter", () => {
    expect(() => run(shell, "cat <<{{x}}\nbody\nA", "A")).toThrow("without a plain delimiter");
  });

  it("refuses a value after a heredoc inside another heredoc", () => {
    expect(() => run(shell, "cat <<A\n$(cat <<B\n{{x}}\nB\n)\nA", "a")).toThrow("inside another heredoc");
  });

  it("refuses a value that would complete the heredoc delimiter", () => {
    expect(() => run(shell, "cat <<END\nE{{x}}\nEND", "ND\ntouch ran")).toThrow('heredoc delimiter "END"');
  });
});
