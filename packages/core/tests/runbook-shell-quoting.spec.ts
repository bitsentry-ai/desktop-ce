import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createExecutionSessionState } from "../src/features/runbooks/execution/session";
import { resolveRequiredRunbookTemplate, resolveRunbookTemplate, ShellParameterRefusal } from "../src/features/runbooks/resolver";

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
  ["text after joined output streams at the end of a quote", "sh -c 'echo hi >&2' 2>/dev/null; v=`true 2>&1`; printf %s {{x}}"],
  ["text after a pattern that starts with #", "[[ a =~ ^# ]] && true # don't\nprintf %s {{x}}"],
  ["a script with a formula and a comment", "echo '*($2+1)' {{x}} # weighted"],
  ["a variable that a trap reads later", "v={{x}}; trap 'printf %s \"$v\"' EXIT"],
  ["text after eval and trap", "trap 'rm -f \"$t\"' EXIT; eval \"$(true)\"; printf %s {{x}}"],
  ["an argument of sh -c", "sh -c 'printf %s \"$1\"' _ {{x}}"],
  ["the comment of a new user", "useradd() { printf '%s ' \"$@\"; }; useradd -ms /bin/bash -c {{x}}"],
  ["an argument called eval", "printf '%s ' {{x}} eval {{x}}"],
  ["the line after a comment about eval and sh -c", "trap - EXIT # sh -c\n  # sh -c\n  v={{x}}; printf %s \"$v\""],
] as const;

/** The shells do not all accept these, but none may run the value. */
const NEVER_RUNS = [
  'a=({{x}}); a+=({{x}}); a=([0]={{x}}); printf %s "$a"',
  "cat <(cat <<A\n{{x}}\nA\n)",
  '[[ a == @(b|c) ]] || printf %s "{{x}}" # it\'s',
  'printf %s "$(true $(echo [[); echo \'{{x}}\')" {{x}}',
  "cat <<A $(true\n{{x}})\nA",
  "cat <<A\n$( # a \\\nit's {{x}}\n)\nA",
  "cat <<-A\n\t\\\nA\nprintf %s {{x}}",
  "cat <<A\n$(true\nA\n)\nprintf %s {{x}}",
  "printf %s $'{{x}}'",
] as const;

const REFUSED = [
  ["[[ a =~ ( ]] #|a) ]] || echo 'one\ntwo'; printf %s {{x}}", "a ]] in a pattern"],
  ["printf %s $'it\\'s {{x}}' {{x}}", "a \\' inside $'...'"],
  ["v=$(cat <<EOF\na\nEOF)\nprintf %s {{x}}", "a ) on the same line"],
  ["printf %s \"$(cat <<-'EOF'\na\n\tEOF )\" {{x}}", "a ) on the same line"],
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
  ['true >&2"$(printf %s {{x}})"', ">& and a file name"],
  ['true >&2" $(printf %s {{x}})"', ">& and a file name"],
  ["cat <<A\n$${params.x}\nA", "directly follow a $"],
  ["printf %s $${params.x}", "directly follow a $"],
  ["printf %s $[{{x}}]", "Use $((...)) instead"],
  ["printf %s $\\\n{{x}}", "split by a line break"],
  ["cat <\\\n<A\n{{x}}\nA", "split by a line break"],
  ["cat <<'EOF'\n{{x}}\nEOF", "Remove the quotes, and put a \\ before each $, ` and \\"],
  ['f() { printf %s {{x}}; }; sh -c "$(declare -f f); f"', "hands a function to another shell"],
  ["f() { printf %s {{x}}; }; export -f f; sh -c f", "hands a function to another shell"],
  ['f() { printf %s {{x}}; }; sh -c "$(decl\'\'are -f f); f"', "hands a function to another shell"],
  ['[[ a =\\\n~ (#) ]] || true; "\\\n{{x}}"', "a # or << in a pattern"],
  ["diff <(sort <<EOF\na\nEOF) f; find . -name {{x}}", "a ) on the same line"],
] as const;

const INDEX_COMMAND = "a[$(touch ran)]";
const INDEX_COMMANDS = [INDEX_COMMAND, "[$(touch ran)]=1"];
const READS_NUMBERS_OR_NAMES = [
  "let {{x}}",
  ...["eq", "ne", "lt", "le", "gt", "ge"].map((operator) => `[[ {{x}} -${operator} 0 ]]`),
  "[[ 1 -\\\nle {{x}} ]]",
  "declare -i n={{x}}",
  "typeset -i n; n={{x}}",
  "declare -i n; n={{x}}",
  "declare -i -a a=({{x}})",
  "declare -ia a; a=({{x}})",
  "declare -ia a; a+=({{x}})",
  "declare -ia a; a[0]={{x}}",
  'declare -a a="({{x}})"',
  "n={{x}}; echo $((n+1))",
  "n={{x}}; echo $[n]",
  "n={{x}}; for ((i=n;i<1;i++)); do true; done",
  "n={{x}}; a[n]=1",
  "a[{{x}}]=1",
  "a[b[0]+{{x}}]=1",
  "a=([{{x}}]=1)",
  "read {{x}} <<< 1",
  "read 'a[{{x}}]' <<< x",
  "unset {{x}}",
  'a[0]=1; unset "a[{{x}}]"',
  "a=(1 2); unset a\\[{{x}}\\]",
  "declare {{x}}=1",
  "wait -n -p {{x}}",
  "HISTCMD={{x}}",
  "OPTIND={{x}}",
  "RANDOM={{x}}",
  "SRANDOM={{x}}",
  "printf -v {{x}} a",
  "[[ (-v {{x}}) ]]",
  "l\\et {{x}}",
];

/** Bash reads the value as a number here, and then also carries out an assignment in it. */
const ASSIGNS = [
  "[[ {{x}} -gt 3 ]]",
  "declare -i n; n={{x}}",
  "n={{x}};echo $(((2*(3+1))+n))",
  "read 'a[{{x}}]' <<< 1",
];

/** Common scripts with values that look a little like the refused ones. */
const NOT_REFUSED = [
  ["printf %s $[1+1] {{x}}", INDEX_COMMAND],
  ["export N={{x}}", INDEX_COMMAND],
  ["hosts=({{x}} b); hosts+=({{x}}); c=([0]={{x}})", INDEX_COMMAND],
  ["[[ {{x}} == a ]]", INDEX_COMMAND],
  ["curl -d {{x}} example.test", INDEX_COMMAND],
  ["read -r a b; echo $((a+b)); login {{x}}", "pa$$w0rd["],
  ["for i in 1 2; do ((i++)); done; grep -E {{x}} a.log", "^web[0-9]+$"],
  ["grep -v '^#' /etc/hosts | grep -E {{x}}", "web[0-9]+$"],
  ["/usr/local/bin/tool --read-only --password {{x}} --index 'items[0]'", "$(a)"],
  ["python3 -c 'print(d[\"{{x}}\"])'", "web-01"],
  ['curl -s "http://example.test/query?query=rate(requests[{{x}}])"', "5m"],
  ["declare -A m; m[{{x}}]=1", "web-01"],
  // A known limit: the value names a variable of the script, and bash then reads the text in that variable as a number.
  ["y=$(date +%s); n={{x}}; echo $((n+1))", "y"],
  ["cat > a.py <<EOF\ncfg[\"{{x}}\"] = 1\nEOF", "web-01"],
  ["if [ -f f ]; then grep -v '^#' f | grep '[0-9]'; fi; echo {{x}}", "a `word`"],
  ["env=1; echo $((1+1)) {{x}}", "--env=prod"],
  ["env=1; docker ps -f {{x}} | while read -r env; do echo \"$env\"; done", "env=prod"],
  ["code=$(curl -s {{x}}); [[ $code -eq 200 ]]", "http://localhost/?code=1"],
  ["code=1; [[ $code -eq 200 ]]; psql -c {{x}}", "code != 1"],
  ["read -r n < f; jq \".items[$(expr {{x}} - 1)].name\" f", "2"],
  ["docker ps -a --filter {{x}} | grep -E 'web[0-9]+' | while read -r name status; do echo \"$name $status\"; done", "status=exited"],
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

function resolve(template: string, value: string, y = ""): string {
  return resolveRequiredRunbookTemplate(template, { params: { x: value, y } }, { shellQuote: true, shellPlatform: "posix" });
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
    () => pick(["f()case a in a) true;; esac", "ca\\\nse a in a) true;; esac", "[[ a =~ ^(#|b) ]]", "[[ a =~ (a<<b) ]]", "x=$(cat <<A\na\nA)", "true >& {{x}}", "a[1<<2]=x"]),
  ])();
  const list = (depth: number): string =>
    command(depth) + pick(["; ", "\n", " && ", " | ", " # it's\n", ";# b) {{x}}\n"]) + command(depth);
  const value = () => Array.from({ length: pick([1, 3, 6]) }, () =>
    pick(["'", '"', ")", "(", "; touch ran; ", "\ntouch ran\n", " # ", "\\", "$(touch ran)", "`touch ran`", "\nE\n", "}", ";;", "esac"])).join("");
  return Array.from({ length: count }, () => [`${list(2)}\nprintf 'END%s' {{x}}`, value()]);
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

it.each(REFUSED)("reads %j as plain text on Windows", (template) => {
  expect(resolveRequiredRunbookTemplate(template, { params: { x: "web-01" } }, { shellQuote: true, shellPlatform: "win32" })).toContain("web-01");
});

describe("shell refusals", () => {
  it.each(UNREADABLE_DELIMITER)("refuses a value after a heredoc delimiter it cannot read in %j", (template) => {
    expect(() => resolve(template, "\nAB\ntouch ran\n")).toThrow("without a plain delimiter");
  });

  it.each(REFUSED)("refuses every value in %j", (template, reason) => {
    for (const value of VALUES) expect(() => resolve(template, value)).toThrow(reason);
  });

  it.each(["010", "y", ...VALUES])("refuses %j in arithmetic", (value) => {
    expect(() => resolve("printf %s $(({{x}} + 1))", value)).toThrow("must be a whole number");
    expect(() => resolve("if !(({{x}})); then true; fi", value)).toThrow("must be a whole number");
  });

  it.each(READS_NUMBERS_OR_NAMES)("refuses a command in an array index in %j", (template) => {
    for (const value of INDEX_COMMANDS) expect(() => resolve(template, value)).toThrow("can build an array index");
    for (const value of ["5", "$5", "a[0]", "^[0-9]+$"]) expect(resolve(template, value)).toContain(`'${value}'`);
  });

  it.each(ASSIGNS)("refuses an assignment in a number in %j", (template) => {
    expect(() => resolve(`flag=1; ${template}; echo $flag`, "flag=0")).toThrow("next to the name flag");
  });

  it.each(["5,flag[0] += 1", "--flag", 'z[fl""ag-$@-]', "z[flag=$-=7]", "1||z[.],flag=0", "z[$$/1,flag=0]", "z[fl\"$x\"ag=0]", "1 y z[flag=0]", "16#a--2,flag=0", "z[fl$[1]ag=0]"])("refuses the hidden assignment %j", (value) => {
    expect(() => resolve("flag=1; [[ {{x}} -gt 3 ]]; echo $flag", value)).toThrow("next to the name flag");
  });

  it("refuses a value that changes another parameter", () => {
    const template = "[[ {{x}} -gt 3 ]]; echo --replicas={{y}}";
    const variable = resolve(template, "5", "replicas").split("='replicas'")[0]?.split("\n").at(-1);
    expect(() => resolve(template, `${String(variable)}=0`, "3")).toThrow(`next to the name ${String(variable)}`);
  });

  it("refuses a command that reaches a file name or an array index as text", () => {
    for (const value of ["$(touch ran)", "<(touch ran)"]) {
      expect(() => resolve('log={{x}}; true >&"my $log"', value)).toThrow("redirects with >&");
      expect(() => resolve("read 'a[{{x}}]' <<< 1", value)).toThrow("array index");
    }
    expect(() => resolve("read 'a[$({{x}})]' <<< 1", "touch ran")).toThrow("array index");
    expect(() => resolve('read "a[<({{x}})]" <<< 1', "touch ran")).toThrow("array index");
  });

  it.each([
    'eval "echo {{x}}"',
    'if true; then eval "$(echo {{x}})"; fi',
    'case a in a) LC_ALL=C eval "echo {{x}}" ;; esac',
    'run() { c="echo $v"; eval "$c"; }; v={{x}}; run',
    'for v in {{x}}; do eval "echo $v"; done',
    "trap 'echo {{x}}' EXIT",
    'v={{x}}; trap "echo $v" EXIT',
    'sh -c "echo {{x}}"',
    'bash +c "echo {{x}}"',
    "/usr/bin/env bash -eo pipefail -c  'echo {{x}}' _ a",
    '"/bin/sh" -coe errexit 2>&1 "echo {{x}}"',
    'echo waiting for db\neval "echo {{x}}"',
    'sudo -u git -H bash -c "echo {{x}}"',
    'v={{x}}; c=\'sh -c "echo $v"\'; eval "$c"',
    "v={{x}}; trap 'bash --norc -c \"echo $v\"' EXIT",
    'for v\n\nin {{x}}; do eval "echo $v"; done',
    'v={{x}}; eval "echo {{ ${v} }}"',
    "v={{x}}; trap 'sh  -ce \"echo $v\"' EXIT",
    "v={{x}}; $'eval' \"echo $v\"",
    'v={{x}}; : {{ ${w:=$v} }}; eval "echo $w"',
    'sh -c \\\n  2>/dev/null "echo {{x}}"',
    "v={{x}}; trap 'sh -oo errexit nounset -c \"echo $v\"' EXIT",
    "v={{x}}; trap 'c=\"echo a; echo $v\"; eval \"$c\"' EXIT",
    "v={{x}}; trap 'c=$(echo echo $v); eval \"$c\"' EXIT",
    "v={{x}}; trap 'c=echo; c+=\" $v\"; eval \"$c\"' EXIT",
    "v={{x}}; trap '\"eval\" \"echo $v\"' EXIT",
    "v={{x}}; trap 'echo a >/dev/null;eval \"echo $v\"' EXIT",
    'v={{x}}; trap "echo it\\\'s; c=\\"echo a; echo \\$v\\"; eval \\"\\$c\\"" EXIT',
    'v={{x}}; : "{{ ${w:=\'$v\'} }}"; eval "echo $w"',
    'm[{{x}}]=1; for i in {{ "${!m[@]}" }}; do eval "echo $i"; done',
  ])("refuses a value that the shell reads again as code in %j", (template) => {
    for (const value of ["$(touch ran)", "a;touch ran"]) expect(() => resolve(template, value)).toThrow("reads that text again as code");
    expect(() => resolve(template, "/var/log/app-1.log")).not.toThrow();
  });

  it.each(["${v}", "${v:-a}", "${none:-$v}", "${none:-${v}}", "\\${none:-$v}", "${!name}", "$\\\nv"])("refuses a value that %s reads in code", (read) => {
    const resolveRead = (script: string) => () => resolveRunbookTemplate(script, { params: { x: "$(touch ran)" } }, { shellQuote: true, shellPlatform: "posix" });
    for (const script of [`eval "echo ${read}"`, `sh -c "echo ${read}"`, `trap "echo ${read}" EXIT`, `w="${read}"; eval "echo $w"`, `trap 'c="echo ${read}"; eval "$c"' EXIT`]) {
      expect(resolveRead(`name=v; v={{x}}; ${script}`)).toThrow("reads that text again as code");
    }
    for (const script of [`echo "${read}"`, `trap 'echo "${read}"' EXIT`, `trap 'LC_ALL=C echo "${read}"' EXIT; eval "echo a"`]) expect(resolveRead(`name=v; v={{x}}; ${script}`)).not.toThrow();
  });

  it.each([
    ["shell names and variables", `: ${"sh ".repeat(3000)}"${"$a".repeat(5000)}"`],
    ["variables before a trap", `echo ${"$a ".repeat(7000)}; trap - EXIT`],
    ["line breaks", `trap - EXIT${"\n".repeat(150_000)}`],
    ["values of 100 KB", "sh -c true; echo {{x}} {{x}}", "a".repeat(100_000)],
    ["uses of a 5 MB output", "grep -c error <<< {{x}}; ".repeat(1000), `${"a".repeat(5_000_000)}\n`],
  ])("checks a long step with many %s quickly", (_name, script, value = "a b") => {
    const start = performance.now();
    resolve(`${script}\necho {{x}}`, value);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("checks a long number and a big JSON output quickly when a step uses them many times", () => {
    const start = performance.now();
    expect(() => resolve(`echo${' "" $(({{x}}+a))'.repeat(2000)}`, "1".repeat(100_000))).toThrow("too long to check");
    const steps = [{ order: 0, status: "completed", structuredOutput: { rows: Array.from({ length: 25_000 }, (_, id) => ({ id, text: "a (b) and c d" })) } }];
    const template = "echo ${steps.0.structuredOutput}; ".repeat(1000);
    expect(resolveRunbookTemplate(template, { steps }, { shellQuote: true, shellPlatform: "posix" }).ok).toBe(true);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("refuses a value after a heredoc that ends a command substitution early on macOS", () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    try {
      expect(() => resolve("r=$(cat <<EOF\n:)\nfind . -name {{x}}", ". -exec id ;")).toThrow("on macOS");
      expect(resolve('r=$(cat <<EOF\n(1) "2)" # 3)\n{{x}}\nEOF\n)\necho {{x}}', "a")).toContain("'a'");
      platform.mockReturnValue("linux");
      expect(resolve("r=$(cat <<EOF\n1) {{x}}\nEOF\n)\necho {{x}}", "a")).toContain("'a'");
    } finally {
      platform.mockRestore();
    }
  });

  it.each(NOT_REFUSED)("allows a harmless value in %j: %j", (template, value) => {
    expect(resolve(template, value)).toContain(`'${value}'`);
  });

  it("refuses an array index and a command that come from different places", () => {
    const params = { x: "a[", y: "$(touch ran)]" };
    const options = { shellQuote: true, shellPlatform: "posix" } as const;
    expect(() => resolveRequiredRunbookTemplate("n={{x}}{{y}}; echo $((n))", { params }, options)).toThrow("array index");
    expect(() => resolve('n={{x}}; read "a[$n]"', "$(touch ran)")).toThrow("array index");
    expect(() => resolve("n={{x}}{{x}}; echo $((n))", "(touch ran)]+a[$")).toThrow("array index");
    for (const x of ["other", "__bs_p1", "1+other"]) {
      for (const template of ["echo $((n))", "declare -i m; m=$n", "[[ $n -eq 1 ]]"]) {
        expect(() => resolveRequiredRunbookTemplate(`other={{y}}; n={{x}}; ${template}`, { params: { x, y: INDEX_COMMAND } }, options)).toThrow("array index");
      }
    }
  });

  it("hides a secure value in the command that is shown", () => {
    const context = { params: { host: "web-01", token: "s3cret" }, parameterDefinitions: [{ key: "token", secure: true }] };
    const shown = resolveRequiredRunbookTemplate("login {{host}} {{token}}", context, { shellQuote: true, shellPlatform: "posix", secureValueMode: "placeholder" });
    expect(shown).toBe("__bs_p1='web-01'\nlogin \"${__bs_p1}\" [secure:token]");
  });

  it("shows a command that it runs, also when a secure value has a quote", () => {
    const context = {
      params: { host: "web 01" },
      globals: { token: "s3cret" },
      parameterDefinitions: [{ key: "login", defaultValue: "it's ${globals.token}" }],
      globalDefinitions: [{ key: "token", secure: true }],
    };
    const template = "login {{login}} $(echo {{host}})";
    const options = { shellQuote: true, shellPlatform: "posix" } as const;
    const real = resolveRequiredRunbookTemplate(template, context, options);
    expect(real).toContain("s3cret");
    const shown = resolveRequiredRunbookTemplate(template, context, { ...options, secureValueMode: "placeholder" });
    expect(shown).toContain("it's [secure-global:token]");
    expect(shown).not.toContain("s3cret");
    expect(shown.slice(shown.indexOf("$("))).toBe(real.slice(real.indexOf("$(")));
  });

  it("does not show a part of a secure value in a message", () => {
    const context = { params: { token: "i987654321=foo$bar" }, parameterDefinitions: [{ key: "token", secure: true }] };
    const show = () => resolveRequiredRunbookTemplate("for ((i=0;i<1;i++)); do echo {{token}}; done", context, { shellQuote: true, shellPlatform: "posix" });
    expect(show).toThrow("next to the name i.");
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
    for (const value of [...VALUES, ...INDEX_COMMANDS]) expect({ value, valueRan: run(shell, template, value).valueRan }).toEqual({ value, valueRan: false });
  });

  it("never runs or changes a value in random scripts", () => {
    let resolved = 0;
    for (const [template, value] of randomScripts(1500)) {
      try {
        resolve(template, value);
      } catch {
        continue;
      }
      resolved += 1;
      const { stdout, valueRan } = run(shell, template, value);
      const [, last] = stdout.split(/END([^]*)$/);
      // Some random scripts never get to END in this shell. Then a plain value must not get there either.
      const expected = last === undefined && !run(shell, template, "plain").stdout.includes("END") ? undefined : value;
      expect({ template, last, valueRan }).toEqual({ template, last: expected, valueRan: false });
    }
    expect(resolved).toBeGreaterThan(200);
  }, 60_000);

  it("does not pass a value on to the environment of programs", () => {
    expect(run(shell, "true {{x}}\nenv", "only-here").stdout).not.toContain("only-here");
  });

  it.each(["Q\u0002'Q", "Q\u0002\u001bQ", "Q\u20ac\u00edQ", "Q\u00e9 'Q", "Q\nQ\\Q", "Q-Q.Q$Q|Q", 'Q"Q$Q`Q'])("hides the secure value %j in the output of set -x and export -p", (token) => {
    const parameterDefinitions = [{ key: "token", secure: true }];
    const { redactor } = createExecutionSessionState({
      executionId: "e", runbookId: "r", runbookRevisionNumber: 1, runbookTitle: "", status: "running", startedAt: "", source: "manual",
      actions: [], globals: {}, globalDefinitions: [], parameterValues: { token }, parameterDefinitions,
    });
    const template = 'set -x; v={{token}}; echo {{token}} "--token={{token}}"; [[ a == {{token}} ]]; [[ a =~ {{token}} ]]; {{token}}; unset PATH PWD OLDPWD; export v; export -p';
    const script = resolveRequiredRunbookTemplate(template, { params: { token }, parameterDefinitions }, { shellQuote: true, shellPlatform: "posix" });
    for (const LC_ALL of ["C", "en_US.UTF-8", "C.UTF-8"]) {
      const { stdout, stderr } = spawnSync(shell, ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL } });
      expect(stderr).toContain("Q");
      expect(redactor.redactString(stdout + stderr)).not.toContain("Q");
    }
  });

  it("puts a whole number in arithmetic", () => {
    expect(run(shell, "printf %s $(({{x}} + 1))", "41").stdout).toBe("42");
  });

  it("never runs a value after a raw value with an escaped quote", () => {
    for (const value of VALUES) {
      const context = { params: { r: "$'it\\'s'", x: value }, parameterDefinitions: [{ key: "r", raw: true }] };
      const resolveScript = () => resolveRequiredRunbookTemplate("printf '%s ' {{r}} {{x}}", context, { shellQuote: true, shellPlatform: "posix" });
      expect(resolveScript).toThrow("a \\' inside $'...'");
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
