import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRequiredRunbookTemplate, ShellParameterRefusal } from "../src/features/runbooks/resolver";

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
  "`; touch ran; `",
  "(touch ran)",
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
  ["a heredoc with a dot in its delimiter", "cat <<END.\nEND\n{{x}}\nEND.\nprintf %s {{x}}"],
  ["a heredoc with spaces in its delimiter", "cat <<' A '\nA\n{{x}}\n A \nprintf %s {{x}}"],
  ["a heredoc in a script with Windows line ends", "cat <<A\r\n{{x}}\r\nA\r\nprintf %s {{x}}"],
  ["the line that starts a heredoc", "cat <<A; printf %s {{x}}\n{{x}}\nA\nprintf %s {{x}}"],
  ["text after a # that follows a value", "printf '%s ' {{x}}#{{x}}"],
  ["text after a # that follows a brace", "printf '%s ' x{#{{x}}"],
  ["text after a # that follows a backtick command", "printf '%s ' `true`#'{{x}}'"],
  ["text after a comment on a continued line", "true \\\n# don't retry\nprintf %s {{x}}"],
  ["text after a # on a continued word", "printf %s a\\\n#'{{x}}'"],
  ["a command substitution with a word that starts with case", 'printf %s "$(true case-1; printf %s {{x}})"'],
  ["text after a bash test and a comment", "[[ a == a ]] || true # don't\nprintf %s {{x}}"],
  ["text after joined output streams", "true >/dev/null 2>&1 && printf %s {{x}}"],
  ["a heredoc in a command substitution through a variable", 'v={{x}}\nprintf %s "$(cat <<A\n$v\nA\n)"'],
] as const;

const REFUSED = [
  ['printf %s "$(case a in a) printf %s {{x}};; esac)"', "a comment or a case inside $(...)"],
  ['x="$(true # it\'s\n)"\nprintf %s {{x}}', "a comment or a case inside $(...)"],
  ["x=$(true;# it's\nprintf %s {{x}})", "a comment or a case inside $(...)"],
  ["echo $( # {{x}}\necho hi)", "a comment or a case inside $(...)"],
  ["x=$(cat <<A\n{{x}}\nA\n)", "a heredoc inside $(...)"],
  ["x=$(cat <<A\na\nA)\nprintf %s {{x}}", "a heredoc inside $(...)"],
  ["cat <(cat <<A\n{{x}}\nA\n)", "a heredoc inside $(...)"],
  ["printf %s `printf %s {{x}}`", "inside backticks"],
  ['printf %s "`printf %s \\"{{x}}\\"`"', "inside backticks"],
  ["(true)# don't\nprintf %s {{x}}", "a # right after )"],
  ['printf %s "$(ca\\\nse a in a) printf %s {{x}};; esac)"', "a comment or a case inside $(...)"],
  ['printf %s "$(f()case a in a) printf %s {{x}};; esac; f)"', "a comment or a case inside $(...)"],
  ['[[ a =~ ^( #|b) ]] || printf %s "{{x}}"', "a comment or a case inside $(...), [[ ]]"],
  ['[[ a =~ ^(b;#|c) ]] || printf %s "{{x}}"', "a comment or a case inside $(...), [[ ]]"],
  ['case a in @(b| #)) ;; *) printf %s "{{x}}";; esac', "a comment or a case inside $(...), [[ ]]"],
  ["[[ a =~ (a<<b) ]] || true\nprintf %s {{x}}", "a heredoc inside $(...), [[ ]]"],
  ["cat <((cat <<A\n'\nA\n) )\nprintf %s {{x}}", "a heredoc inside $(...)"],
  ["x=$((cat <<A\n'\nA\n) )\nprintf %s {{x}}", "a line break inside $((...))"],
  ["x=$((a=1) )\nprintf %s {{x}}", "without a second )"],
  ["true >& {{x}}", ">& with a file name"],
  ['true >&"a{{x}}"', ">& with a file name"],
  ["true >&2{{x}}", ">& with a file name"],
  ['[[ a =~ ^(#|$) ]] || printf %s "{{x}}"', "a # right after ( or |"],
  ['[[ a == @(b|#*) ]] || printf %s "{{x}}"', "a # right after ( or |"],
  ["cat <<A\n$${params.x}\nA", "directly follow a $"],
  ["printf %s $${params.x}", "directly follow a $"],
  ["printf %s $[{{x}}]", "Use $((...)) instead"],
  ["cat <<A $(true\n{{x}})\nA", "a heredoc inside $(...)"],
  ["cat <<A\n$( # a \\\nit's {{x}}\n)\nA", "a comment or a case inside $(...)"],
  ["cat <<-A\n\t\\\nA\nprintf %s {{x}}", "a continued end word in a heredoc"],
  ["cat <<A\n$(true\nA\n)\nprintf %s {{x}}", "a heredoc that ends inside $(...)"],
  ["printf %s $\\\n{{x}}", "split by a line break"],
  ["cat <\\\n<A\n{{x}}\nA", "split by a line break"],
] as const;

const NOT_A_DELIMITER = [
  ["cat <<A\n{{x}}\nA", " A"],
  ["cat <<A\n{{x}}\nA", "a\nA \nb"],
  ["cat <<A\n{{x}}\nA", "\tA"],
  ["cat <<-A\n{{x}}\n\tA", "a\n A\nb"],
  ["cat <<' A'\n{{x}}\n A", "A"],
] as const;

const DELIMITER = [
  ["cat <<A\n{{x}}\nA", "A"],
  ["cat <<A\n{{x}}\nA", "a\nA\ntouch ran"],
  ["cat <<-A\n{{x}}\n\tA", "a\n\t\tA\ntouch ran"],
  ["cat <<' A'\n{{x}}\n A", "a\n A\ntouch ran"],
  ["cat <<'A '\n{{x}}\nA ", "a\nA \ntouch ran"],
  ["cat <<A\r\n{{x}}\r\nA\r\n", "a\nA\r\ntouch ran"],
  ["cat <<END\nE{{x}}D\ntouch ran\nEND", "N"],
  ["cat <<A\n{{x}}A\ntouch ran\nA", "a\n"],
] as const;

const UNREADABLE_DELIMITER = [
  "cat <<{{x}}\nbody\nA",
  "a[1<<2]=x\necho {{x}}\n2]=x",
  "cat <<-{{x}}\n{{x}}\nA",
  "cat <<A{{x}}\n{{x}}\nA",
  "cat <<'A'{{x}}\n{{x}}\nA",
  "cat <<A\\\nB\nA\n{{x}}\nAB",
  "cat <<$'A'\n{{x}}\nA",
  'cat <<"A\\$B"\n{{x}}\nA$B',
  "cat <<A$(B)\nA$\n{{x}}\nA$(B)",
  "cat <<A\u00A0B\nA\n{{x}}\nA\u00A0B",
  "cat <<'\u00C9'\n{{x}}\n\u00C9",
] as const;

const BASH_TEMPLATES = [
  ["an ANSI-C string", "printf %s $'{{x}}'"],
  ["an ANSI-C string with an escaped quote", "printf %s $'it\\'s {{x}}' {{x}}"],
  ["an ANSI-C string with a backslash before the value", "printf %s $'\\{{x}}' {{x}}"],
  ["an ANSI-C string with other braces", "printf %s $'{{\\'}} {{x}}'"],
  ["text after a here-string", 'cat <<<"$HOME"\nprintf %s {{x}}'],
] as const;

function resolve(template: string, value: string): string {
  return resolveRequiredRunbookTemplate(template, { params: { x: value } }, { shellQuote: true, shellPlatform: "posix" });
}

function run(shell: string, template: string, value: string) {
  return runScript(shell, resolve(template, value));
}

function runScript(shell: string, script: string) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "shell-quoting-"));
  try {
    const { stdout } = spawnSync(shell, ["-c", script], { cwd, encoding: "utf8" });
    return { stdout, valueRan: existsSync(path.join(cwd, "ran")) };
  } finally {
    rmSync(cwd, { recursive: true });
  }
}

it.each([
  ["cat <<A\n{{x}}\nA", "A\n", "posix", 'heredoc delimiter "A"'],
  ["((n=1<<4))\necho {{x}}", "a", "posix", "<< inside ((...))"],
  ["cat <<{{x}}", "a", "posix", "without a plain delimiter"],
  ["cat <<A\n$(cat <<B\n{{x}}\nB\n)\nA", "a", "posix", "inside another heredoc"],
  ["echo {{x}}", "a\nb", "win32", "must not contain newlines on Windows"],
  ["echo ^{{x}}", "a", "win32", "directly follow a ^"],
  ["echo {{x}}", "%PATH%", "win32", "must not contain % on Windows"],
  ['echo "{{x}}"', "%PATH:~0,1%", "win32", "must not contain % on Windows"],
  ["echo {{x}}", "50%", "win32", "must not contain % on Windows"],
] as const)("throws a typed refusal for %j with %j on %s", (template, value, shellPlatform, message) => {
  const refused = () => resolveRequiredRunbookTemplate(template, { params: { x: value } }, { shellQuote: true, shellPlatform });
  expect(refused).toThrow(message);
  expect(refused).toThrow(ShellParameterRefusal);
});

it.each([
  ['echo it`s "{{x}}"', 'echo it`s "a & calc"'],
  ['echo it\'s "{{x}}"', 'echo it\'s "a & calc"'],
  ['echo # "{{x}}"', 'echo # "a & calc"'],
  ['echo "a \\" {{x}}', 'echo "a \\" "a & calc"'],
  ['echo 5" disk\necho {{x}}', 'echo 5" disk\necho "a & calc"'],
  ['echo ^" {{x}}', 'echo ^" "a & calc"'],
])("keeps a value inside double quotes for cmd.exe in %j", (template, command) => {
  const options = { shellQuote: true, shellPlatform: "win32" } as const;
  expect(resolveRequiredRunbookTemplate(template, { params: { x: "a & calc" } }, options)).toBe(command);
});

describe("shell refusals", () => {
  it.each(UNREADABLE_DELIMITER)("refuses a value after a heredoc delimiter it cannot read in %j", (template) => {
    expect(() => resolve(template, "\nAB\ntouch ran\n")).toThrow("without a plain delimiter");
  });

  it.each(DELIMITER)("refuses a value that ends the heredoc in %j: %j", (template, value) => {
    expect(() => resolve(template, value)).toThrow("heredoc delimiter");
  });

  it.each(REFUSED)("refuses every value in %j", (template, reason) => {
    for (const value of VALUES) expect(() => resolve(template, value)).toThrow(reason);
  });

  it.each(["010", ...VALUES])("refuses %j in arithmetic", (value) => {
    expect(() => resolve("printf %s $(({{x}} + 1))", value)).toThrow("must be a whole number");
    expect(() => resolve("if !(({{x}})); then true; fi", value)).toThrow("must be a whole number");
  });

  it("refuses a value that a continued line turns into the heredoc delimiter", () => {
    const value = "x\nE\\\nND\ntouch ran\n";
    expect(() => resolve("cat <<END\n$(printf %s {{x}})\nEND", value)).toThrow('heredoc delimiter "END"');
  });

  it("refuses a value that would complete the heredoc delimiter", () => {
    expect(() => resolve("cat <<END\nE{{x}}\nEND", "ND\ntouch ran")).toThrow('heredoc delimiter "END"');
  });
});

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

  it("puts a whole number in arithmetic", () => {
    expect(run(shell, "printf %s $(({{x}} + 1))", "41").stdout).toBe("42");
  });

  it("keeps a value literal after a raw value with an escaped quote", () => {
    for (const value of VALUES) {
      const context = { params: { r: "$'it\\'s'", x: value }, parameterDefinitions: [{ key: "r", raw: true }] };
      const script = resolveRequiredRunbookTemplate("printf '%s ' {{r}} {{x}}", context, { shellQuote: true, shellPlatform: "posix" });
      expect({ value, ...runScript(shell, script) }).toEqual({ value, valueRan: false, stdout: expect.stringContaining(value) as string });
    }
  });

  it.each(NOT_A_DELIMITER)("allows a value that only looks like the delimiter in %j: %j", (template, value) => {
    expect(run(shell, template, value)).toEqual({ valueRan: false, stdout: `${value}\n` });
  });

  it("allows the delimiter as a value when more text follows on the line", () => {
    expect(run(shell, "cat <<A\n{{x}} b\nA", "A").stdout).toBe("A b\n");
  });

  it("never runs a value in a comment", () => {
    for (const value of VALUES) {
      expect(run(shell, "# {{x}}\necho hi # {{x}}", value)).toEqual({ valueRan: false, stdout: "hi\n" });
    }
  });
});
