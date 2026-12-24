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
  ["text after a heredoc with a partly quoted delimiter", 'cat <<"A"B\n\'\nAB\nprintf %s {{x}}'],
  ["a heredoc line that ends like the delimiter", "cat <<A\n{{x}}A\n{{x}}\nA"],
  ["a command substitution in a heredoc", "cat <<A\n$(printf %s {{x}})\nA\nprintf %s {{x}}"],
  ["a backslash before a value in a heredoc", "cat <<A\n\\{{x}}\nA"],
  ["a heredoc whose delimiter continues the line before", "cat <<A\nfoo\\\nA\n{{x}}\nA\nprintf %s {{x}}"],
  ["text after an arithmetic shift", "n=$((1<<4))\nprintf %s {{x}}"],
  ["a heredoc with a dot in its delimiter", "cat <<END.\nEND\n{{x}}\nEND.\nprintf %s {{x}}"],
  ["text after a heredoc with spaces in its delimiter", "cat <<' A '\nA\n'\n A \nprintf %s {{x}}"],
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
  ["a heredoc in a command substitution", 'v=$(cat <<A\n{{x}}\nA\n)\nprintf %s "$v"'],
  ["a heredoc in a process substitution or a subshell", "(cat <<A\n{{x}}\nA\n)"],
  ["a heredoc that ends inside a command substitution", "cat <<A\n$(true\n)\nA\nprintf %s {{x}}"],
  ["text after a comment in a quoted command substitution", 'v="$(true # it\'s\n)"\nprintf %s {{x}}'],
  ["a command substitution after a comment", "v=$(true;# it's\nprintf %s {{x}})\nprintf %s \"$v\""],
  ["text after a # that follows a )", "(true)# don't\nprintf %s {{x}}"],
  ["single quotes that hold a split operator", "printf '%s\\n' '$\\\n(' {{x}}"],
  ["text after a comment that holds a split operator", "# $\\\n(echo hi)\nprintf %s {{x}}"],
  ["text after a quoted heredoc that holds a split operator", "cat <<'EOF'\n$\\\n(\nEOF\nprintf %s {{x}}"],
  ["text after $[...]", "echo $[1+1]\nprintf %s {{x}}"],
  ["text after words that start with case", 'printf %s "$(echo casey; grep case-insensitive none)" {{x}}'],
  ["a value next to a value", "printf %s {{x}}{{x}}"],
] as const;

/** The shells do not all accept these, but none may run the value. */
const NEVER_RUNS = [
  "v=$(cat <<A\na\nA)\nprintf %s {{x}}",
  "cat <(cat <<A\n{{x}}\nA\n)",
  '[[ a == @(b|c) ]] || printf %s "{{x}}" # it\'s',
  'printf %s "$(true $(echo [[); echo \'{{x}}\')" {{x}}',
  "cat <<A $(true\n{{x}})\nA",
  "cat <<A\n$( # a \\\nit's {{x}}\n)\nA",
  "cat <<-A\n\t\\\nA\nprintf %s {{x}}",
  "cat <<A\n$(true\nA\n)\nprintf %s {{x}}",
  "printf %s $'{{x}}'",
  "printf %s $'it\\'s {{x}}' {{x}}",
] as const;

const REFUSED = [
  ['printf %s "$(case a in a) printf %s {{x}};; esac)"', "a case inside $(...)"],
  ['echo "$(case a in (a) echo ok;; esac)" {{x}}', "a case inside $(...)"],
  ["printf '%s ' \"$(ca\\\nse a in a) printf '%s ' {{x}};; esac)\"", "a case inside $(...)"],
  ["printf '%s ' \"$(f()case a in a) printf '%s ' {{x}};; esac; f)\"", "a case inside $(...)"],
  ["printf %s `printf %s {{x}}`", "inside backticks"],
  ['printf %s "`printf %s \\"{{x}}\\"`"', "inside backticks"],
  ['[[ a =~ ^(#|b) ]] || printf %s "{{x}}"', "a # or << in a pattern"],
  ['[[ a =~ ^(b;#|c) ]] || printf %s "{{x}}"', "a # or << in a pattern"],
  ['case a in @(b| #)) ;; *) printf %s "{{x}}";; esac', "a # or << in a pattern"],
  ["[[ a =~ (a<<b) ]] || true\nprintf %s {{x}}", "a # or << in a pattern"],
  ['[[ a =~ ^(#|$) ]] || printf %s "{{x}}"', "a # or << in a pattern"],
  ["[[ !(false)# ]] || printf %s {{x}}", "a # or << in a pattern"],
  ["cat <((cat <<A\n'\nA\n) )\nprintf %s {{x}}", "a line break inside $((...))"],
  ["cat <<'\u00C9'\n{{x}}\n\u00C9", "a quoted end word"],
  ["n=$((cat <<A\n'\nA\n) )\nprintf %s {{x}}", "a line break inside $((...))"],
  ["n=$((a=1) )\nprintf %s {{x}}", "without a second )"],
  ["true >& {{x}}", ">& and a file name"],
  ['true >&"a{{x}}"', ">& and a file name"],
  ["true >&2{{x}}", ">& and a file name"],
  ["cat <<A\n$${params.x}\nA", "directly follow a $"],
  ["printf %s $${params.x}", "directly follow a $"],
  ["printf %s $[{{x}}]", "Use $((...)) instead"],
  ["printf %s $\\\n{{x}}", "split by a line break"],
  ["cat <\\\n<A\n{{x}}\nA", "split by a line break"],
  ["cat <<'EOF'\n{{x}}\nEOF", "Remove the quotes, and put a \\ before each $, ` and \\"],
  ['cat <<"A"B\n{{x}}\nAB', "a quoted end word"],
] as const;

const INDEX_COMMAND = "a[$(touch ran)]";
const READS_NUMBERS_OR_NAMES = [
  "let {{x}}",
  "[[ {{x}} -eq 0 ]]",
  "[[ 1 -\\\nle {{x}} ]]",
  "declare -i n={{x}}",
  "typeset -i n; n={{x}}",
  "n={{x}}; echo $((n+1))",
  "n={{x}}; for ((i=n;i<1;i++)); do true; done",
  "read {{x}} <<< 1",
  "unset {{x}}",
  "declare {{x}}=1",
  "n={{x}}; a[n]=1",
  "OPTIND={{x}}",
  "RANDOM={{x}}",
  "printf -v {{x}} a",
  "[[ -v {{x}} ]]",
] as const;
const ARRAY_INDEXES = [
  "read 'a[{{x}}]' <<< x",
  'a[0]=1; unset "a[{{x}}]"',
  "a[{{x}}]=1",
  "a[b[0]+{{x}}]=1",
] as const;

const HEREDOC_VALUES = [
  ["cat <<A\n{{x}}\nA", " A"],
  ["cat <<A\n{{x}}\nA", "A"],
  ["cat <<A\n{{x}}\nA", "a\nA\ntouch ran"],
  ["cat <<A\n{{x}}\nA", "a\u0001$(touch ran)"],
  ["cat <<-A\n{{x}}\n\tA", "a\n\t\tA\ntouch ran"],
  ["cat <<END\n{{x}}\nEND", "x\nE\\\nND\ntouch ran"],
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
] as const;

function resolve(template: string, value: string): string {
  return resolveRequiredRunbookTemplate(template, { params: { x: value } }, { shellQuote: true, shellPlatform: "posix" });
}

/** A fixed seed, so that a failure repeats. */
function randomScripts(count: number): [string, string][] {
  let seed = 461;
  const pick = <T,>(items: readonly T[]): T => {
    seed = (seed * 48271) % 2147483647;
    return items[seed % items.length] as T;
  };
  const word = (depth: number): string => {
    if (depth === 0) return pick(["a", "{{x}}", "'{{x}}'", '"{{x}}"', "a#{{x}}", "\\'"]);
    return pick([
      () => `"${word(depth - 1)} ${pick(["it's", "b)", "# c", '\\"'])} {{x}}"`,
      () => `$(${list(depth - 1)})`,
      () => `"$(${list(depth - 1)})${pick(["", " #", ")"])}"`,
      () => `$'${pick(["q\\'r", "{{x}}"])}'`,
      () => word(0),
    ])();
  };
  const command = (depth: number): string => pick([
    () => `echo ${word(depth)} ${word(0)}`,
    () => `v=${word(depth)}`,
    () => `(${depth === 0 ? "true" : list(depth - 1)})`,
    () => `case a in ${pick(["a", "(a"])}) echo ${word(depth)};; esac`,
    () => `cat <<${pick(["E", "-E"])}\n${word(depth)} it's {{x}}\nE\n`,
    () => `[[ a =~ ${pick(["^(a|b)", "[(] #", "( ]] #|a)", "x) #"])} ]] || echo ${word(depth)}`,
    () => `echo a ${pick([">&2", "2>&1", ">&", "<&", ">"])} ${word(0)}`,
    () => `n=$((${list(0)}) )`,
  ])();
  const list = (depth: number): string =>
    command(depth) + pick(["; ", "\n", " && ", " | ", " # it's\n", ";# b) {{x}}\n"]) + command(depth);
  const value = () => Array.from({ length: pick([1, 3, 6]) }, () =>
    pick(["'", '"', ")", "(", "; touch ran; ", "\ntouch ran\n", " # ", "\\", "$(touch ran)", "`touch ran`", "\nE\n", "}", ";;", "esac"])).join("");
  return Array.from({ length: count }, () => [`${list(2)}\necho {{x}}`, value()]);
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
  ["((n=1<<4))\necho {{x}}", "a", "posix", "<< inside ((...))"],
  ["cat <<{{x}}", "a", "posix", "without a plain delimiter"],
  ["cat <<A\n$(cat <<B\n{{x}}\nB\n)\nA", "a", "posix", "inside another heredoc"],
  ["echo {{x}}", "a\nb", "win32", "must not contain newlines on Windows"],
  ["echo ^{{x}}", "a", "win32", "directly follow a ^"],
  ["echo {{x}}", "%PATH%", "win32", "must not contain % on Windows"],
  ['echo "{{x}}"', "%PATH:~0,1%", "win32", "must not contain % on Windows"],
  ["echo {{x}}", "50%", "win32", "must not contain % on Windows"],
  ["let {{x}}", INDEX_COMMAND, "posix", "array index"],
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

it.each([
  ["node a.js {{x}} b", "C:\\dir\\", 'node a.js "C:\\dir\\\\" b'],
  ['node a.js "{{x}}" b', "C:\\dir\\", 'node a.js "C:\\dir\\\\" b'],
  ['node a.js "{{x}}file" b', "C:\\dir\\", 'node a.js "C:\\dir\\file" b'],
  ["node a.js {{x}}", 'a\\"b', 'node a.js "a\\\\""b"'],
])("doubles a backslash before a quote on Windows in %j", (template, value, command) => {
  expect(resolveRequiredRunbookTemplate(template, { params: { x: value } }, { shellQuote: true, shellPlatform: "win32" })).toBe(command);
});

describe("shell refusals", () => {
  it.each(UNREADABLE_DELIMITER)("refuses a value after a heredoc delimiter it cannot read in %j", (template) => {
    expect(() => resolve(template, "\nAB\ntouch ran\n")).toThrow("without a plain delimiter");
  });

  it.each(REFUSED)("refuses every value in %j", (template, reason) => {
    for (const value of VALUES) expect(() => resolve(template, value)).toThrow(reason);
  });

  it.each(["010", ...VALUES])("refuses %j in arithmetic", (value) => {
    expect(() => resolve("printf %s $(({{x}} + 1))", value)).toThrow("must be a whole number");
    expect(() => resolve("if !(({{x}})); then true; fi", value)).toThrow("must be a whole number");
  });

  it.each(ARRAY_INDEXES)("refuses a value that is not a number in the array index of %j", (template) => {
    for (const value of ["n", INDEX_COMMAND, ...VALUES]) expect(() => resolve(template, value)).toThrow("must be a whole number");
    expect(resolve(template, "3")).toBe(template.replace("{{x}}", "3"));
  });

  it.each(READS_NUMBERS_OR_NAMES)("refuses a command in an array index in %j", (template) => {
    expect(() => resolve(template, INDEX_COMMAND)).toThrow("can build an array index");
    for (const value of ["5", "$5", "a[0]", "^[0-9]+$"]) expect(resolve(template, value)).toContain(`'${value}'`);
  });

  it("allows such a value in a script that reads no numbers or names", () => {
    for (const template of ["export N={{x}}", "[[ {{x}} == a ]]", "curl -d {{x}} example.test"]) {
      expect(resolve(template, INDEX_COMMAND)).toContain(`'${INDEX_COMMAND}'`);
    }
  });

  it("refuses an array index and a command that come from different places", () => {
    const params = { x: "a[", y: "$(touch ran)]" };
    const options = { shellQuote: true, shellPlatform: "posix" } as const;
    expect(() => resolveRequiredRunbookTemplate("n={{x}}{{y}}; echo $((n))", { params }, options)).toThrow("array index");
    expect(() => resolve('n={{x}}; read "a[$n]"', "$(touch ran)")).toThrow("array index");
  });

  it("hides a secure value in the command that is shown", () => {
    const context = { params: { host: "web-01", token: "s3cret" }, parameterDefinitions: [{ key: "token", secure: true }] };
    const shown = resolveRequiredRunbookTemplate("login {{host}} {{token}}", context, { shellQuote: true, shellPlatform: "posix", secureValueMode: "placeholder" });
    expect(shown).toBe("__bs_p1='web-01'\nlogin \"${__bs_p1}\" [secure:token]");
  });

  it("does not reuse a variable name of the script", () => {
    expect(resolve("__bs_p1=b; echo $__bs_p1 {{x}}", "a")).toBe("___bs_p1='a'\n__bs_p1=b; echo $__bs_p1 \"${___bs_p1}\"");
  });
});

describe.each(SHELLS)("shell quoting under %s", (shell) => {
  it.each(TEMPLATES)("keeps a value literal in %s", (_name, template) => {
    for (const value of VALUES) {
      const result = run(shell, template, value);
      expect({ value, ...result }).toEqual({ value, valueRan: false, stdout: expect.stringContaining(value) as string });
    }
  });

  it.each(NEVER_RUNS)("never runs a value in %j", (template) => {
    for (const value of VALUES) expect({ value, valueRan: run(shell, template, value).valueRan }).toEqual({ value, valueRan: false });
  });

  it("never runs a value in random scripts", () => {
    let resolved = 0;
    for (const [template, value] of randomScripts(1000)) {
      try {
        resolve(template, value);
      } catch {
        continue;
      }
      resolved += 1;
      expect({ template, value, valueRan: run(shell, template, value).valueRan }).toEqual({ template, value, valueRan: false });
    }
    expect(resolved).toBeGreaterThan(200);
  }, 60_000);

  it("does not pass a value on to the environment of programs", () => {
    expect(run(shell, "true {{x}}\nenv", "only-here").stdout).not.toContain("only-here");
  });

  it("puts a whole number in arithmetic", () => {
    expect(run(shell, "printf %s $(({{x}} + 1))", "41").stdout).toBe("42");
  });

  it("never runs a value after a raw value with an escaped quote", () => {
    for (const value of VALUES) {
      const context = { params: { r: "$'it\\'s'", x: value }, parameterDefinitions: [{ key: "r", raw: true }] };
      const script = resolveRequiredRunbookTemplate("printf '%s ' {{r}} {{x}}", context, { shellQuote: true, shellPlatform: "posix" });
      expect({ value, valueRan: runScript(shell, script).valueRan }).toEqual({ value, valueRan: false });
    }
  });

  it.each(HEREDOC_VALUES)("keeps a heredoc value literal in %j: %j", (template, value) => {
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
