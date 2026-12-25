import type { JsonInputObject, JsonValue } from "../../shared/json";
import { jsonValueSchema } from '../../shared/json'
import { shellEscape } from "../agent-runtime/shared/ssh-journal-query-builder";
import { getSecureRedactionMarker } from "./redactor";
import { isRecord, safeJsonParse } from "../../shared/values";
import { z } from "zod";

export interface TemplateParameterDefinition {
  key: string;
  defaultValue?: string;
  required?: boolean;
  secure?: boolean;
  raw?: boolean;
}

export interface TemplateGlobalDefinition {
  key: string;
  value?: string;
  secure?: boolean;
  raw?: boolean;
}

export interface TemplateStepOutputRecord {
  actionId?: string;
  order: number;
  status: string;
  input?: JsonInputObject;
  output?: string;
  error?: string;
  exitCode?: number;
  statusCode?: number;
  metadata?: JsonInputObject;
  structuredOutput?: JsonInputObject;
}

export interface TemplateResolverContext {
  params?: Record<string, string | undefined>;
  globals?: Record<string, string | undefined>;
  steps?: TemplateStepOutputRecord[];
  parameterDefinitions?: TemplateParameterDefinition[];
  globalDefinitions?: TemplateGlobalDefinition[];
  secureParams?: Iterable<string>;
  secureGlobals?: Iterable<string>;
  wrapStepValue?: (value: string) => string;
  /** Wraps a value given for the run; the author's default stays as written. */
  wrapParamValue?: (value: string) => string;
}
export const templateSecureValueModeSchema = z.enum([
  "raw",
  "placeholder",
]);

export type TemplateSecureValueMode = z.infer<typeof templateSecureValueModeSchema>;

export interface TemplateResolutionOptions {
  preserveMissing?: boolean;
  secureValueMode?: TemplateSecureValueMode;
  shellQuote?: boolean;
  shellPlatform?: "posix" | "win32";
  /** The template is a JSON text: values are escaped inside its strings. See {@link isJsonBodyTemplate}. */
  jsonBody?: boolean;
}

export interface TemplateResolutionResult {
  value: string;
  ok: boolean;
  missing: string[];
  references: string[];
  secureReferences: string[];
  warnings: string[];
}

interface LookupResult {
  resolved: boolean;
  value?: string;
  /** The value as JSON, when it comes from structured output. */
  json?: string;
  secure: boolean;
  raw?: boolean;
  fromDefaultValue?: boolean;
  marker?: string;
  missingReference?: string;
}

const DEFAULT_VALUE_GLOBAL_PATTERN = /\$\{\s*globals\.([^}]*)\}/g;

type ShellQuoteState = "none" | "single" | "double" | "ansiSingle" | "backtick" | "heredoc" | "quotedHeredoc";

interface ShellContextFrame {
  quote: ShellQuoteState;
  parenDepth: number;
  arithmetic?: "expansion" | "command";
  /** The current command up to here. */
  command?: ShellCommand;
  /** The name for the output of this place, as in `v=$(echo $w)`, where `v` gets `w`. */
  output?: string;
  /** Whether this place is in text that a shell reads again as code. */
  inCode?: boolean;
}

/** The current word, without quotes and backslashes. */
interface ShellWord {
  text: string;
  isDigits: boolean;
  isRedirect: boolean;
  hasParen: boolean;
  isName: boolean;
  hasPlus: boolean;
  isOption: boolean;
  /** Whether it is an option with a c, as in `-ec`. */
  takesCode: boolean;
  /** The variable that it sets. */
  sets?: string;
}

/** The current word of a script in quoted text, without quotes and backslashes. */
interface QuotedWord {
  /** With a line break where a backslash joins two lines. */
  text: string;
  /** Whether it can be the file of a redirect. */
  isFile: boolean;
  /** How many words can still come between a shell and its `-c`. Below 0, there is no shell. */
  shellNames: number;
}

/** The open quotes and brackets in quoted text, and how many there were at the last `v=`. */
interface Nesting {
  characters: RegExp;
  open: string[];
  assignedAt?: number;
}

/** What the check needs to know of a command. It reads each character once, so the time grows with the size of the script. */
interface ShellCommand {
  /** The first three words, from the command name on. */
  words: string[];
  count: number;
  word: ShellWord;
  /** The word before this one. */
  last?: ShellWord;
  /** The last characters, with a _ for each space, < and > in quotes and for each value with special characters. */
  tail: string;
  isFileNext: boolean;
  isPrint: boolean;
  /** Which word can be `useradd`, after the options of `sudo`. */
  toolIndex: number;
  setsLoginShell: boolean;
  /** How many option names can still come after a shell without and with a `-c`. Below 0, there is no such shell. */
  shells: [number, number];
  quotedWord: QuotedWord;
  /** Whether its quoted text has an eval or `sh -c` before this place. */
  quotesCode: boolean;
  /** Without and with single quotes and `[`, because one in a comment opens nothing. */
  nestings: Nesting[];
  /** Whether quoted text has a `v=` with no quote or operator after it. */
  isAfterEquals: boolean;
  hasIn?: boolean;
}

interface ShellHeredoc {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

type QuoteRules = "posix" | "win32" | "json";

interface ShellQuoteTracker {
  platform: QuoteRules;
  template: string;
  frames: ShellContextFrame[];
  escaped: boolean;
  inComment: boolean;
  atWordStart: boolean;
  refusal: string | null;
  pendingHeredocs: ShellHeredoc[];
  activeHeredoc: (ShellHeredoc & { frameDepth: number }) | null;
  lineBuffer: string;
  /** The heredoc text inside `$(...)` and `<(...)`, in which bash 3.2 also counts each `(` and `)`. */
  substitutedText: string;
  /** Whether the script can have text that a shell reads again as code. */
  runsText: boolean;
  /** The variables that the script sets from a value with special characters. */
  unsafeNames: Set<string>;
  /** For each variable, the variables that the script sets from it. */
  copies: Map<string, Set<string>>;
  /** The variables that the script reads in text that a shell reads again as code. */
  namesInCode: Set<string>;
  /** Where the template last has an eval or `sh -c`, and the same for the text that is read now. */
  lastCode: number;
  lastCodeInText: number;
  outputs: number;
  /** Whether the script reads a number or a variable name. */
  readsName?: boolean;
  /** What the name of each variable starts with. */
  prefix?: string;
  /** How many characters the checks have read. */
  work: number;
  /** Where the current placeholder or text starts and ends in the template. */
  placeholder: { start: number; end: number };
  /** The variables that the script reads its values from. */
  variables: Map<string, { name: string; value: string; isPlain: boolean }>;
  /** The values that the shown command must not have. */
  hidden: Set<string>;
  /** What the shown command has in place of the current value. */
  shown: string | null;
}

function createShellQuoteTracker(platform: QuoteRules, template: string): ShellQuoteTracker {
  const runsText = platform === "posix" && /eval|trap|sh(?:ell)?\b|[-+]\w*c/i.test(template.replace(/["'\\\n]/g, ""));
  return {
    platform,
    template,
    frames: [{ quote: "none", parenDepth: 0 }],
    escaped: false,
    inComment: false,
    atWordStart: true,
    refusal: platform === "posix" ? (UNCLEAR_SYNTAX.find(([pattern]) => pattern.test(joinWords(template)))?.[1] ?? null) : null,
    pendingHeredocs: [],
    activeHeredoc: null,
    lineBuffer: "",
    substitutedText: "",
    runsText,
    unsafeNames: new Set(),
    copies: new Map(),
    namesInCode: new Set(),
    lastCode: runsText ? findLastCode(template) : -1,
    lastCodeInText: -1,
    outputs: 0,
    work: 0,
    placeholder: { start: 0, end: 0 },
    variables: new Map(),
    hidden: new Set(),
    shown: null,
  };
}

function currentShellFrame(state: ShellQuoteTracker): ShellContextFrame {
  return state.frames[state.frames.length - 1] ?? { quote: "none", parenDepth: 0 };
}

interface NextTemplateDelimiter {
  start: number;
  kind: "legacy" | "context";
  closing: "}}" | "}";
}

function findNextTemplateDelimiter(
  template: string,
  cursor: number,
): NextTemplateDelimiter | null {
  const pattern = /\{\{|\$\{/g;
  pattern.lastIndex = cursor;
  const next = pattern.exec(template);
  if (next === null) return null;
  return next[0] === "{{" ? { start: next.index, kind: "legacy", closing: "}}" } : { start: next.index, kind: "context", closing: "}" };
}

/** The script cannot take this parameter value safely, so nothing may run. The message says why. */
export class ShellParameterRefusal extends Error {
  override readonly name = "ShellParameterRefusal";
}

function escapeWindowsCmdValue(value: string, state: ShellQuoteTracker, wasEscaped: boolean): string {
  if (wasEscaped) {
    throw new ShellParameterRefusal("Shell parameters cannot directly follow a ^ on Windows.");
  }
  if (/[\r\n]/.test(value)) {
    throw new ShellParameterRefusal("Shell parameter value must not contain newlines on Windows.");
  }
  if (value.includes("%")) {
    throw new ShellParameterRefusal("Shell parameter value must not contain % on Windows, because cmd.exe replaces %NAME% even inside quotes.");
  }
  const inQuotes = currentShellFrame(state).quote === "double";
  // Programs read \" as a quote, so a backslash before one is doubled.
  const beforeQuote = !inQuotes || state.template[state.placeholder.end] === '"';
  const escaped = value.replace(beforeQuote ? /(?<!\\)\\+(?="|$)/g : /(?<!\\)\\+(?=")/g, "$&$&").replace(/"/g, '""');
  return inQuotes ? escaped : `"${escaped}"`;
}

/** Whether a template is JSON text. A value that is the whole template has no text around it to change, so it needs no quotes. */
export function isJsonBodyTemplate(template: string, contentType?: string | null): boolean {
  const sample = template.replace(/\{\{[^{}]*\}\}|\$\{[^{}]*\}/g, "1").trim();
  if (sample === "1") return false;
  if (/json/i.test(contentType ?? "") || (/^[[{]/.test(sample) && safeJsonParse<unknown>(sample, undefined) !== undefined)) return true;
  // JSON lines and broken JSON: an object with a quoted key counts whatever the content type says.
  if (/^[\s[]*\{\s*"/.test(template)) return true;
  // Other broken JSON counts only without a content type. "[critical] Host is down" is text.
  return (contentType ?? "").trim() === "" && /^\s*(?:\{(?!\{)|\[\s*(?:[^\sA-Za-z]|(?:true|false|null)\s*,)[^\]]*")/.test(template);
}

function escapeJsonValue(value: string, reference: string, state: ShellQuoteTracker, wasEscaped: boolean, json?: string): string {
  if (wasEscaped) {
    throw new ShellParameterRefusal(`The value for ${reference} cannot directly follow a \\ in JSON.`);
  }
  if (currentShellFrame(state).quote === "double") return JSON.stringify(value).slice(1, -1);
  if (json !== undefined) return json;
  const literal = value.trim();
  if (!["true", "false", "null"].includes(literal) && !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(literal)) {
    throw new ShellParameterRefusal(`The value for ${reference} must be a JSON number, true, false or null, because its placeholder is not in quotes. Put the placeholder in quotes to send text.`);
  }
  spend(state, value.length);
  return literal;
}

const NUMBER_OR_NAME_COMMANDS = new Set(["HISTCMD", "OPTIND", "RANDOM", "SRANDOM", "declare", "let", "local", "read", "readonly", "typeset", "unset", "wait"]);

/** Joins a word that a line break or empty quotes split, as in `decl''are`. */
const joinWords = (script: string): string => script.replace(/(?<!\\)((?:\\\\)*)\\\n|''|""/g, "$1");

/** Whether bash reads a text as a number or a variable name. It then runs the commands in an array index, as in `a[$(id)]`. */
function readsNumberOrName(script: string): boolean {
  const code = script.replace(/\$\(\([\d\s+*/%-]*\)\)|\$\[[\d\s+*/%-]*\]|\b(?:grep|ls)(?:\s+-\w+)+/g, "");
  const text = code.replace(/["'\\]/g, "");
  return /\(\(|\$\[|\$\{!(?!\w+\[[@*]\]\})/.test(code) ||
    /-(?:eq|ne|lt|le|gt|ge|v)\b|\bprintf\s+-v/.test(text) ||
    /\]\+?=/.test(text.replace(/\[\d+\]/g, "")) ||
    text.split(/[^\w./-]+/).some((word) => NUMBER_OR_NAME_COMMANDS.has(word));
}

/** A division without a number before it, two words in a row, and a character that no number has. */
const NUMBER_ENDS = [/(?:^|=)\s*\/|\/\//, /(?<=\w)\s+(?=\w)/, /(?<=(?<![\w#@])[a-z_]\w*\s*(?:\+\+|--))\s*(?=\w)/i, /[^\w\s@#+*/%<>=!&|^~?:,()\]-]/];

/** A $ word can be a digit of a name, as in `z[k$[8]s=0]`. */
const withoutDigits = (name: string): string => name.replace(/\d/g, "");

/** The variable that bash changes when it reads the value as a number, as in `dry=0`, `dry++` or `--dry`. */
function findAssignedName(value: string, names: Map<string, string>): string | undefined {
  // In an array index, bash first drops quotes and fills in variables. Most are empty, but after a = or before a / one can be a number.
  const plain = value.replace(/\$(?:\d|[a-z_]\w*|[@*#?!$-]|\[[\d\s+*/%-]*\])/gi, "$$").replace(/["'\\]/g, "");
  const filled = plain.replace(/(=?)\$(?=\s*(\/)?)/g, (_, sign: string, slash?: string) => (slash ? `${sign}0` : sign && "=0,"));
  const number = filled.replace(/(?<![<>])[=!<>]=|=>/g, "<").replace(/^([^?:[]*):/, "$1.");
  // It stops at the first text that is not a number, as in `-q --dry` or `host:80`, but it reads the index after words, and there it can skip text.
  const ends = NUMBER_ENDS.map((pattern) => number.search(pattern)).filter((index) => index >= 0);
  const end = Math.min(...ends, number.length);
  const isText = !/^[\w\s]*\[/.test(number.slice(end));
  const parts = (isText ? number.slice(0, end) : number).replace(/\s/g, "").split(/\b/);
  const last = parts.map((part) => /=|\+\+|--/.test(part)).lastIndexOf(true);
  const hasDollar = value.includes("$");
  const nameOf = (text: string) => names.get(hasDollar ? withoutDigits(text) : text);
  const assigned = parts.find((part, index) => nameOf(part) !== undefined &&
    (/^(?:[-+*/%&|^]|<<|>>)?=|^(?:\+\+|--)/.test(parts[index + 1] ?? "") ||
      /(?:\+\+|--)$/.test(parts[index - 1] ?? "") ||
      (index < last && parts[index + 1]?.startsWith("["))));
  // The message shows the name in the script, because the value can be secret.
  return assigned === undefined ? undefined : nameOf(assigned);
}

const LET = /(?:^|[\n;&|(){!]|\b(?:then|do|else|elif|if|while|until|command|builtin|time))[ \t]*let\s[^\n;&|]*/g;
/** Where a script reads a variable: `$n`, `((n > 1))`, `n -gt 1`, `$[n]`, `let` and `export`. */
const READ_VARIABLES = [/\$\w+/g, /\(\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)\)/g, /\b[a-z_]\w*(?=\s{1,9}-(?:eq|ne|lt|le|gt|ge)\b)/gi, /-(?:eq|ne|lt|le|gt|ge)\s+\S+/g, /\$\[[^\]]*/g, LET, /\b(?:export|declare\s+-\w*x)\s[^\n;&|]*/g];
const NUMBER_PLACES = [
  /\(\(|\$\[/,
  /\[\[[\s(](?:(?!\s\]\]|\[\[[\s(]).)*\s-(?:eq|ne|lt|le|gt|ge)\b/s,
  /\]\+?=/,
  /\b(?:HISTCMD|OPTIND|S?RANDOM)\+?=/,
  /\b(?:declare|local|readonly|typeset)(?:\s+-(?!declare|local|readonly|typeset)\w+)*\s+-\w*i/,
];

/** Whether the script gives an array index to a command that reads a name, as in `read "a[$n]"`. */
function namesArrayIndex(text: string): boolean {
  return text.split(/[\n;&|]/).some((command) => /[\w}]\[(?!\d+\]|[\]*@^:])/.test(command) && readsNumberOrName(command));
}

/** Some checks read text again at each value. This stops them before a very long step can block the app. */
function spend(state: ShellQuoteTracker, characters: number): void {
  state.work += characters;
  if (state.work > 10_000_000) throw new ShellParameterRefusal("This step is too long to check with its Shell parameter values. Split it into smaller steps.");
}

/** A value can be in many places, and each place holds a copy. This stops them before they fill the memory. */
function requireFits(length: number): void {
  if (length > 10_000_000) throw new ShellParameterRefusal("This step is larger than 10 MB with its values filled in. Use the values in fewer places, or use shorter values.");
}

function requireNoAssignment(state: ShellQuoteTracker, script: string): void {
  const variables = [...state.variables.values()];
  const values = variables.map(({ value }) => value);
  const text = script.replace(/\$\(\([\d\s+*/%-]*\)\)|["']|\\(?!\()|\[\d+\]/g, "");
  const readsNumber = NUMBER_PLACES.some((place) => place.test(text)) || text.match(LET) !== null || namesArrayIndex(text) ||
    (values.some((value) => value.includes("[")) && readsNumberOrName(script));
  if (!readsNumber) return;
  const reads: string[] = READ_VARIABLES.flatMap((pattern) => script.match(pattern) ?? []).join(" ").match(/[a-z_]\w*/gi) ?? [];
  const names = [...new Set(["GLOBIGNORE", "HOME", "IFS", "PATH", "TMPDIR", ...variables.map(({ name }) => name), ...reads])];
  const known = new Map(names.map((name) => [name, name]));
  const knownWithoutDigits = new Map(names.map((name) => [withoutDigits(name), name]));
  for (const value of values) {
    const name = findAssignedName(value, value.includes("$") ? knownWithoutDigits : known);
    if (name !== undefined) {
      // A secure value can also be a part of the script.
      const shown = reads.includes(name) && !state.template.includes(name) ? "of a variable" : name;
      throw new ShellParameterRefusal(`Shell parameter values must not contain =, ++ or -- next to the name ${shown}. The script uses that name and reads a number, as in $((n)), [[ $n -gt 3 ]] or a[$n]=1, so bash could change it there.`);
    }
  }
}

function requireNoIndexCommand(state: ShellQuoteTracker): void {
  const inValues = (pattern: RegExp) => [...state.variables.values()].some(({ value }) => pattern.test(value));
  const script = joinWords(state.template);
  const hasCommand = inValues(/\$[({\\]|[<>](?:\\\n)*\(|`/) ||
    (inValues(/\$$/) && inValues(/^[[({]/)) || (inValues(/[<>]$/) && inValues(/^\(/));
  const outputs = script.replace(/>&[ \t]*(?:\d+|-)(?=["']?(?:[\s;&|()<>`]|$))/g, "").match(/>&[ \t]*(?:\\[^]|[^\s\\;&|()<>"']|'[^']*'|"[^"]*")+/g) ?? [];
  if ((hasCommand || inValues(/\$\[/)) && outputs.some((output) => /[$`]/.test(output))) {
    throw new ShellParameterRefusal("Shell parameter values must not contain $(, ${, $[, <( or a ` in a script that redirects with >& to a name in a variable. Bash runs a command there. Use > file 2>&1 instead.");
  }
  const hasIndex = inValues(/\[|^\s*\(/) || /[^\s[]\[|\[[^\s[]|=["']?\(/.test(script);
  if (hasCommand && hasIndex && readsNumberOrName(script)) {
    throw new ShellParameterRefusal("Shell parameter values must not contain $(, ${, <( or a ` when the script and the values can build an array index, as in a[$(x)]. Bash runs a command there.");
  }
}

/** Where the last double quote without a backslash is. */
function findDoubleQuote(text: string, end: number): number {
  let index = text.lastIndexOf('"', end);
  while (index > 0 && text[index - 1] === "\\") index = text.lastIndexOf('"', index - 1);
  return index;
}

/** Refuses a value in `read 'a[$({{x}})]'`: bash reads the command in that text again. */
function requireNoIndexText(state: ShellQuoteTracker, quote: ShellQuoteState): void {
  const { template, placeholder } = state;
  state.readsName ??= readsNumberOrName(template);
  if (!state.readsName) return;
  const isSingle = /single/i.test(quote);
  const open = isSingle ? template.lastIndexOf("'", placeholder.start - 1) : findDoubleQuote(template, placeholder.start - 1);
  spend(state, placeholder.start - open);
  const last = template.slice(open + 1, placeholder.start);
  let command = /\\[$`]/;
  if (quote === "double") command = /\\[$`]|[<>]\(/;
  if (isSingle) command = /[$<>]\(|`/;
  if (!command.test(last)) return;
  const text = `${open > 0 && template[open - 1] === "[" ? "a[" : ""}${last}`.replace(/\[[^[\]]*\]/g, "");
  const [index = ""] = /(?:\w|\(\s*)\\?\[[^]*$/.exec(text) ?? [];
  if (command.test(index)) {
    throw new ShellParameterRefusal("Shell parameters cannot be used in a command that the script writes as text in an array index, as in 'a[$({{x}})]'. Bash reads that text again.");
  }
}

const BEFORE_COMMAND = new Set(["", "!", "{", "then", "do", "else", "elif", "if", "while", "until", "command", "builtin", "time", "coproc"]);
const SETS_VARIABLES = new Set([undefined, "export", "declare", "local", "readonly", "typeset"]);

const SHELLS = new Set(["sh", "ash", "bash", "csh", "dash", "fish", "ksh", "mksh", "rbash", "tcsh", "zsh", "$SHELL", "$BASH"]);

const startWord = (): ShellWord => ({ text: "", isDigits: true, isRedirect: false, hasParen: false, isName: true, hasPlus: false, isOption: false, takesCode: false });

const startQuotedWord = (): QuotedWord => ({ text: "", isFile: false, shellNames: -1 });

const startCommand = (): ShellCommand => ({
  words: [], count: 0, word: startWord(), tail: "", isFileNext: false, isPrint: false, toolIndex: 0, setsLoginShell: false,
  shells: [-1, -1], quotedWord: startQuotedWord(), quotesCode: false, isAfterEquals: false,
  nestings: [/["`(){}]/, /["'`(){}[\]]/].map((characters) => ({ characters, open: [] })),
});

function readWord(word: ShellWord, character: string, before: string): void {
  const isWordCharacter = /\w/.test(character);
  word.hasParen ||= character === "(";
  word.isRedirect ||= word.isDigits && /[<>]/.test(character);
  word.isDigits &&= /[\d&]/.test(character);
  if (/["'\\]/.test(character)) return;
  // The $ of $'eval' and $"eval" is not a part of the word.
  if (before === "$") word.text += before;
  if (word.isName && character === "=" && word.text !== "") word.sets = word.text.replace("+", "");
  word.isName &&= !word.hasPlus && (isWordCharacter || (character === "+" && word.text !== ""));
  word.hasPlus ||= character === "+";
  word.takesCode ||= word.isOption && character === "c";
  word.isOption = word.text === "" ? /[-+]/.test(character) : word.isOption && isWordCharacter;
  if (character !== "$") word.text += character;
}

/** As in `sudo -n useradd -s /bin/bash`. But `sudo -s bash` and `sudo -u useradd -s bash` run the shell. */
function followLoginTool(command: ShellCommand, text: string): void {
  if (command.count !== command.toolIndex) return;
  if (command.count === 0 && /^(?:.*\/)?(?:sudo|doas)$/.test(text)) command.toolIndex = 1;
  else if (command.count > 0 && text.startsWith("-")) command.toolIndex += /^-.*[aeghmprtuCDRTU]$/.test(text) ? 2 : 1;
  else command.setsLoginShell = /^(?:.*\/)?(?:user(?:add|mod)|adduser|chsh)$/.test(text);
}

/** How many names an option of a shell needs, as in `-eo pipefail`. Below 0, the word is not an option. */
function countNames(word: string): number {
  if (/^--(?:rcfile|init-file)$/.test(word)) return 1;
  return /^[-+]/.test(word) ? (/^[-+]\w+/.exec(word)?.[0].match(/o/gi)?.length ?? 0) : -1;
}

/** Follows the options after each shell. */
function followShells(command: ShellCommand, { text, takesCode }: ShellWord): void {
  const names = countNames(text);
  let [plain, withCode] = command.shells.map((left) => (left < 0 ? left : left + names));
  if (takesCode) [plain, withCode] = [-1, Math.max(plain, withCode)];
  const isLoginShell = command.setsLoginShell && /^(?:-\w*s|--shell)$/.test(command.last?.text ?? "");
  if (SHELLS.has(text.slice(text.lastIndexOf("/") + 1)) && !isLoginShell) plain = Math.max(plain, 0);
  command.shells = [plain, withCode];
}

function endWord(command: ShellCommand): void {
  const { word, words, count, last } = command;
  const { text } = word;
  const isFile = word.isRedirect || command.isFileNext;
  command.isFileNext = /[<>][&|]?$/.test(command.tail);
  command.word = startWord();
  if (isFile) return;
  if (words[0] === "function" && count === 2 && text === "{") {
    Object.assign(command, { words: [], count: 0, toolIndex: 0 });
    return;
  }
  if (last === undefined) command.isPrint = /^(?:echo|printf|grep)$/.test(text);
  if (count > 0 || !(BEFORE_COMMAND.has(text) || /^-(?!\w*v)|^\w+\+?=/i.test(text))) {
    followShells(command, word);
    followLoginTool(command, text);
    if (count < 3) words.push(text);
    command.count += 1;
  }
  command.last = word;
}

const isBetweenWords = ({ tail }: ShellCommand): boolean => tail === "" || /\s$/.test(tail);

/** Reads the next character of a script. The result is true after an eval or `sh -c`. */
function endsWithCode(word: QuotedWord, character: string): boolean {
  if (!/[\s<>]/.test(character)) {
    if (!/["'\\]/.test(character)) word.text += character;
    return false;
  }
  const { text: read, isFile, shellNames } = word;
  const text = read.replace(/\n/g, "");
  const isRedirect = /[<>]/.test(character);
  word.text = "";
  word.isFile = isRedirect || (isFile && text === "");
  if (text === "" || (isRedirect && /^[\d&]+$/.test(text))) return false;
  const names = countNames(text);
  // Any option can have a value, as in `fish -d 3 -c`.
  if (/sh$|\$\{?(?:SHELL|BASH)\}?$/.test(text)) word.shellNames = 0;
  else if (!isFile) word.shellNames = shellNames < 0 || names < 0 ? Math.max(shellNames - 1, -1) : Math.max(shellNames + names, 1);
  return [text, read].some((part) => /(?:(?<![a-z])|\$\w*)eval(?:\n|$)/.test(part)) || (shellNames >= 0 && /^[-+]\w*c/.test(text));
}

const isEscapedAfter = ({ tail }: ShellCommand): boolean => CONTINUED_LINE.test(tail);

const OPENED_BY = new Map([['"', '"'], ["'", "'"], ["`", "`"], [")", "("], ["}", "{"], ["]", "["]]);

/** Follows the quotes and brackets of a script in quoted text. In double quotes, that script has its own quotes after a backslash. */
function followNesting(command: ShellCommand, { characters, open }: Nesting, character: string, quote: ShellQuoteState): void {
  const { tail } = command;
  const last = open.at(-1);
  if (!characters.test(character) || (last === "'" && character !== "'")) return;
  let isRead = !isEscapedAfter(command);
  if (character === "'") isRead = last !== '"' && !/single|none/i.test(quote);
  else if (/["`]/.test(character) && quote !== "single") isRead = !isRead;
  if (!isRead) return;
  const opener = OPENED_BY.get(character);
  if (opener !== undefined && opener === last && !(/["']/.test(character) && tail.endsWith("="))) open.pop();
  else if (/["'`({[]/.test(character)) open.push(character);
}

/** Follows each `v=` in quoted text until its value ends. */
function followAssignment(command: ShellCommand, character: string, quote: ShellQuoteState): void {
  const { tail, quotedWord, nestings } = command;
  const isAssignment = character === "=" && quotedWord.text !== "" && /[\w:+\]]["'\\]*$/.test(tail);
  const isEnd = /[\s<>;&|]/.test(character) && !isEscapedAfter(command);
  if (!isAssignment && !isEnd && /[^"'`(){}[\]]/.test(character)) return;
  for (const nesting of nestings) {
    followNesting(command, nesting, character, quote);
    const { length } = nesting.open;
    if (isAssignment) nesting.assignedAt = Math.min(nesting.assignedAt ?? length, length);
    else if (isEnd && length <= (nesting.assignedAt ?? -1)) nesting.assignedAt = undefined;
  }
}

/** Text in quotes can be a script of its own, as in `trap 'v="$w"; sh -c "$v"' EXIT`. */
function readQuotedScript(command: ShellCommand, character: string, quote: ShellQuoteState): void {
  const { tail, quotedWord } = command;
  followAssignment(command, character, quote);
  if (character === "=" && /\w$/.test(tail)) command.isAfterEquals = true;
  else if (/[;&|]/.test(character) || (character === '"' && !tail.endsWith("="))) command.isAfterEquals = false;
  if (character === "\n" && isEscapedAfter(command)) quotedWord.text += "\n";
  else if (/none|backtick/.test(quote) && /[\s<>]/.test(character)) command.quotedWord = startQuotedWord();
  else if (endsWithCode(quotedWord, character)) command.quotesCode = true;
}

/** Adds text to the current command. */
function readCommand(frame: ShellContextFrame, text: string, quote: ShellQuoteState): void {
  const command = (frame.command ??= startCommand());
  const isPlain = /none|backtick/.test(quote);
  for (const read of text) {
    const character = isPlain ? read : read.replace(/[\s<>]/, "_");
    const { tail } = command;
    if (!isBetweenWords(command) && (/\s/.test(character) || (/[<>]/.test(character) && /[^\d&<>]$/.test(tail)))) endWord(command);
    if (/[&{]/.test(character)) command.isPrint = false;
    readQuotedScript(command, read, quote);
    if (!(tail + character).endsWith("__")) command.tail = (tail + character).slice(-6);
    if (!/\s/.test(character)) readWord(command.word, character, tail.slice(-1));
  }
}

/** Whether the last word is text that eval, trap, `sh -c` or `bash -eo pipefail -c` reads as code. */
function isInCode({ inCode, command }: ShellContextFrame): boolean {
  if (inCode === true) return true;
  if (command === undefined || command.word.isRedirect || command.isFileNext) return false;
  const [plain, withCode] = command.shells;
  return /^(?:eval|trap)$/.test(command.words[0] ?? "") || (!command.isPrint && (withCode >= 0 || (plain >= 0 && command.word.takesCode)));
}

/** The variable that the current word sets. */
function assignedName({ command }: ShellContextFrame): string | undefined {
  if (command === undefined) return undefined;
  const { words: [name, second, third], count, word, last } = command;
  // In `v=ok > {{x}}` the value is only the file. In `v=<(true){{x}}` it is a part of v.
  if (word.isRedirect || command.isFileNext) return word.hasParen ? last?.sets : undefined;
  if (/^(?:for|select)$/.test(name ?? "") && count > 1 && (third ?? word.text) === "in") return second;
  if (name === "printf" && second === "-v") return third;
  return SETS_VARIABLES.has(name) ? word.sets : undefined;
}

/** The names that get a value at this place. */
const targetsOf = (frame: ShellContextFrame): string[] => [assignedName(frame), frame.output].filter((name) => name !== undefined);

function addCopy({ copies }: ShellQuoteTracker, frame: ShellContextFrame, source: string): void {
  const targets = copies.get(source) ?? new Set();
  copies.set(source, targets);
  for (const target of targetsOf(frame)) targets.add(target);
}

/** The current place, with the command around it. That command waits, so one look at it is enough. */
function enterFrame(state: ShellQuoteTracker): ShellContextFrame {
  const frame = currentShellFrame(state);
  if (frame.output !== undefined) return frame;
  state.outputs += 1;
  frame.output = `$(${String(state.outputs)})`;
  const outer = state.frames.at(-2);
  if (outer === undefined) return frame;
  frame.inCode = isInCode(outer);
  addCopy(state, outer, frame.output);
  return frame;
}

/** A function can use a variable before the line that sets it, so this looks at the whole script. */
function requireNoUnsafeNameInCode({ copies, unsafeNames, namesInCode, variables }: ShellQuoteTracker): void {
  if (unsafeNames.size > 0) unsafeNames.add("!");
  // A Set also gives the names that this loop adds to it.
  for (const name of unsafeNames) for (const target of copies.get(name) ?? []) unsafeNames.add(target);
  if ([...namesInCode].some((name) => unsafeNames.has(name))) refuseInCode([...variables.values()].map(({ value }) => value));
}

const PLAIN_VALUE = /^[\w@%+=:,./-]*$/;

function refuseInCode(values: string[]): never {
  const isLineBreak = values.filter((value) => !PLAIN_VALUE.test(value)).every((value) => PLAIN_VALUE.test(value.trimEnd()));
  const lineBreak = isLineBreak ? " This value ends with a line break or a space, as the output of a step does. Remove it in that step, as in hostname | tr -d '\\n'." : "";
  throw new ShellParameterRefusal(`Shell parameter values in the text of eval, trap or sh -c can only have letters, numbers and _@%+=:,./- because the shell reads that text again as code.${lineBreak} Keep the value out of the text, as in v={{x}}; trap 'rm "$v"' EXIT or sh -c 'df "$1"' _ {{x}}.`);
}

function followValue(state: ShellQuoteTracker, reference: string, value: string): void {
  if (state.inComment || !state.runsText) return;
  const frame = enterFrame(state);
  const isPlain = state.variables.get(reference)?.isPlain ?? PLAIN_VALUE.test(value);
  if (isPlain) spend(state, 10 * value.length);
  else {
    if (isInCode(frame)) refuseInCode([value]);
    for (const name of targetsOf(frame)) state.unsafeNames.add(name);
  }
  readCommand(frame, isPlain ? value || '""' : "_", frame.quote);
}

function followVariable(state: ShellQuoteTracker, frame: ShellContextFrame, script: string, index: number): void {
  const text = script.slice(index + 1);
  const read = /^(?:\\\n|[\w{!:=])*/.exec(text)?.[0].replace(/\\\n/g, "") ?? "";
  const name = /^(?:\{!|\{?\w*)/.exec(read)?.[0].replace("{", "") ?? "";
  const assigned = /^\{(\w+):?=/.exec(read)?.[1];
  // In ${w:=$v}, w can get any value.
  if (assigned !== undefined && !/^[^=]*=(?:[^$`{}"'\\~]|"[^$`{}"\\]*"|'[^$`{}"'\\]*')*\}/.test(text)) state.copies.set("!", (state.copies.get("!") ?? new Set()).add(assigned));
  if (!readsVariable(state, frame, index)) return;
  if (isInCode(frame)) state.namesInCode.add(name);
  addCopy(state, frame, name);
}

function requireWholeNumber(state: ShellQuoteTracker, value: string): string {
  spend(state, value.length);
  if (!/^-?(?:0|[1-9]\d*)$/.test(value)) {
    throw new ShellParameterRefusal("Shell parameter value in arithmetic must be a whole number without leading zeros.");
  }
  return value;
}

/** The longest _ before a bs_p of the script, or one _. */
function longestRun(template: string): string {
  return (template.match(/(?<!_)_+(?=bs_p)/g) ?? []).reduce((longest, run) => (run.length > longest.length ? run : longest), "_");
}

/** Shells never read the value of a variable as code, so the script gets each value through one. */
function shellVariableFor(state: ShellQuoteTracker, reference: string, value: string): string {
  const known = state.variables.get(reference);
  if (known !== undefined) return known.name;
  spend(state, value.length);
  state.prefix ??= `${longestRun(state.template)}_bs_p`;
  const name = `${state.prefix}${String(state.variables.size + 1)}`;
  state.variables.set(reference, { name, value, isPlain: PLAIN_VALUE.test(value) });
  return name;
}

function shellQuoteForContext(value: string, reference: string, state: ShellQuoteTracker, json?: string): string {
  const frame = currentShellFrame(state);
  const wasEscaped = state.escaped;
  state.escaped = false;
  if (state.platform === "json") return escapeJsonValue(value, reference, state, wasEscaped, json);
  if (state.platform === "win32") return escapeWindowsCmdValue(value, state, wasEscaped);
  if (state.refusal !== null) throw new ShellParameterRefusal(state.refusal);
  if (process.platform === "darwin") requireNoEarlyEnd(state);
  requireNoIndexText(state, frame.quote);
  followValue(state, reference, value);
  state.atWordStart = false;
  if (frame.arithmetic !== undefined) return requireWholeNumber(state, value);
  const variable = `\${${shellVariableFor(state, reference, value)}}`;
  if (state.activeHeredoc !== null) state.lineBuffer += variable;
  return (wasEscaped ? "\\" : "") + quoteVariable(variable, state.inComment ? "none" : frame.quote);
}

/** Each form has an even number of quotes, so it never changes how the shell reads the text after it. */
function quoteVariable(variable: string, quote: ShellQuoteState): string {
  switch (quote) {
    case "quotedHeredoc":
      throw new ShellParameterRefusal("Shell parameters cannot be used in a heredoc with a quoted end word, such as <<'EOF'. Remove the quotes, and put a \\ before each $, ` and \\ in the text.");
    case "backtick":
      throw new ShellParameterRefusal("Shell parameters cannot be used inside backticks. Use $(...) instead.");
    case "heredoc":
    case "double":
      return variable;
    case "single":
      return `'"${variable}"'`;
    case "ansiSingle":
      return `'"${variable}"$'`;
    case "none":
      return `"${variable}"`;
  }
}

const WORD_BOUNDARY_CHARS = new Set([" ", "\t", "\n", ";", "|", "&", "(", ")", "<", ">"]);

/** Shells do not agree on these, or read them in ways that depend on more than quotes. */
const SPLIT_OPERATOR = /^(?:\$(?:\\\n)+(?:[$('[{]|$)|<(?:\\\n)+<|[<>(](?:\\\n)+\()/;
/** Bash expands such a file name twice, and the second time it runs the commands in a value. */
const JOINED_OUTPUT = /^>(?:\\\n)*&(?![ \t]*[\w./-]+[\s;&|()<>])/;
const COMMENT_SIGN_IN_PATTERN = "Shell parameters cannot be used in a script with a # or << in a pattern. Put the pattern in a variable.";
const UNCLEAR_SYNTAX: [RegExp, string][] = [
  [/=~(?:(?!\]\]|=~).)*(?:[\s;&|()<>]#|<<)/, COMMENT_SIGN_IN_PATTERN],
  [/(?:^|[[\n])(?:(?!=~)[^[\n])*=~[^[\n]*\s\]\][^[\n]*\s\]\]/, "Shell parameters cannot be used in a script with a ]] in a pattern. Put the pattern in a variable."],
  [/[?*+@!]\([^()\n]*\)?(?:(?<=[\s;&|()<>])#|<<)/, COMMENT_SIGN_IN_PATTERN],
  [/(?:\]|\$\{!?(?:\w+|[@*]))@P\}/, "Shell parameters cannot be used in a script with ${name@P}, because bash runs the commands in the text of that variable."],
  [/(?<![\w./-])(?:declare|export|typeset)\s+-\w*f/, "Shell parameters cannot be used in a script that hands a function to another shell with declare -f or export -f. Pass the value as an argument instead."],
];

// The delimiter must end inside the text: what follows it could be a value, which the shell reads as part of it.
const HEREDOC_HEADER =
  /^<<(-?)[ \t]*((?:\\.|'[^'\n]*'|"[^"\\\n]*"|[^ \t\n;&|<>()`'"\\$\]\u0080-\uFFFF])+)(?=[ \t\n;&|<>)])/;

const CONTINUED_LINE = /(?<!\\)(?:\\\\)*\\$/;

function parseHeredocHeader(text: string): { heredoc: ShellHeredoc; length: number } | null {
  const [header, dash, word] = HEREDOC_HEADER.exec(text) ?? [];
  if (header === undefined) return null;
  return {
    heredoc: {
      delimiter: word.replace(/\\(.)|'([^']*)'|"([^"]*)"/g, "$1$2$3"),
      quoted: /[\\'"]/.test(word),
      stripTabs: dash === "-",
    },
    length: header.length,
  };
}

/** Inside $(...), bash also ends a heredoc at a line such as `EOF)`. Other shells read on. */
function refuseJoinedEndWord(state: ShellQuoteTracker): void {
  const heredoc = state.activeHeredoc;
  if (heredoc === null || heredoc.frameDepth === 1) return;
  spend(state, state.lineBuffer.length / 50);
  if (!state.lineBuffer.trimStart().startsWith(heredoc.delimiter)) return;
  state.refusal = "Shell parameters cannot follow a heredoc end word and a ) on the same line. Put the ) on the next line.";
}

/** Whether bash 3.2 finds the end of the `$(...)` in this heredoc text. It skips quoted text and comments. */
function endsSubstitution(text: string): boolean {
  let depth = 0;
  const plain = text.replace(/\s#.*|\\[^]|'[^']*'?|"(?:\\[^]|[^"\\])*"?/g, "");
  for (const part of plain.match(/[()]/g) ?? []) {
    depth += part === "(" ? 1 : -1;
    if (depth < 0) return true;
  }
  return false;
}

function requireNoEarlyEnd(state: ShellQuoteTracker): void {
  spend(state, state.substitutedText.length);
  if (endsSubstitution(state.substitutedText)) {
    throw new ShellParameterRefusal("Shell parameters cannot follow a ) without a ( in a heredoc inside $(...) on macOS. Its shell ends the $(...) there. Remove the ) from the text.");
  }
}

function openNextHeredoc(state: ShellQuoteTracker): void {
  const next = state.pendingHeredocs.shift();
  state.lineBuffer = "";
  state.activeHeredoc = next === undefined ? null : { ...next, frameDepth: state.frames.length };
  if (next === undefined) return;
  state.substitutedText += "\n";
  state.frames.push({ quote: next.quoted ? "quotedHeredoc" : "heredoc", parenDepth: 0 });
}

function advanceNewlineState(state: ShellQuoteTracker): void {
  if (currentShellFrame(state).arithmetic !== undefined) {
    state.refusal = "Shell parameters cannot follow a line break inside $((...)).";
  }
  const heredoc = state.activeHeredoc;
  spend(state, state.lineBuffer.length / 50);
  if (heredoc !== null && !heredoc.quoted && CONTINUED_LINE.test(state.lineBuffer)) {
    state.lineBuffer = state.lineBuffer.slice(0, -1);
    return;
  }
  state.inComment = false;
  state.atWordStart = true;
  if (heredoc !== null) {
    const line = heredoc.stripTabs ? state.lineBuffer.replace(/^\t+/, "") : state.lineBuffer;
    state.lineBuffer = "";
    if (line !== heredoc.delimiter) return;
    state.frames.length = heredoc.frameDepth;
  }
  openNextHeredoc(state);
}

function openParens(state: ShellQuoteTracker, arithmetic?: "expansion"): number {
  state.frames.push({ quote: "none", parenDepth: 0, arithmetic });
  state.atWordStart = true;
  return 2;
}

/** Reads the `$` forms that mean the same in unquoted text, double quotes and heredocs. */
function tryAdvanceDollar(
  state: ShellQuoteTracker,
  text: string,
  index: number,
): number | null {
  if (text[index] !== "$") return null;
  const next = text[index + 1];
  state.atWordStart = false;
  if (next === "$") return 2;
  if (next === "(") return openParens(state, text[index + 2] === "(" ? "expansion" : undefined);
  if (next === "[") {
    const closed = /^\$\[[\w\s$+*/%<>=!&|^~?:,-]*\]/.exec(text.slice(index));
    if (closed !== null) return closed[0].length;
    state.refusal = "Shell parameters cannot follow $[...]. Use $((...)) instead.";
  } else if (next === undefined) {
    state.refusal = "Shell parameters cannot directly follow a $.";
  }
  return null;
}

function openBackticks(state: ShellQuoteTracker): number {
  state.atWordStart = false;
  state.frames.push({ quote: "backtick", parenDepth: 0 });
  return 1;
}

function tryAdvanceUnquotedSpecialPair(
  state: ShellQuoteTracker,
  frame: ShellContextFrame,
  text: string,
  index: number,
): number | null {
  const character = text[index] ?? "";
  const next = text[index + 1] ?? "";
  if (character === "$" && next === "'") {
    frame.quote = "ansiSingle";
    state.atWordStart = false;
    return 2;
  }
  if (character === "(" && next === "(" && frame.arithmetic === undefined) {
    state.frames.push({ quote: "none", parenDepth: 0, arithmetic: "command" });
    return 1;
  }
  if (character !== "<" || next !== "<") return null;
  if (frame.arithmetic === "command") {
    state.refusal = "Shell parameters cannot follow << inside ((...)). Use $((...)) instead.";
  }
  if (frame.arithmetic !== undefined) return null;
  if (text[index + 2] === "<") return 3;
  const parsed = parseHeredocHeader(text.slice(index));
  if (parsed === null) {
    state.refusal = "Shell parameters cannot follow a heredoc without a plain delimiter.";
    return null;
  }
  if (state.activeHeredoc !== null) {
    state.refusal = "Shell parameters cannot follow a heredoc inside another heredoc.";
    return null;
  }
  state.pendingHeredocs.push(parsed.heredoc);
  state.atWordStart = false;
  return parsed.length;
}

function closeParen(state: ShellQuoteTracker, frame: ShellContextFrame, next: string | undefined): void {
  if (frame.arithmetic === "expansion" && frame.parenDepth === 1 && next !== ")") {
    state.refusal = "Shell parameters cannot follow $((...) without a second ) right after it. Put a space between the two (.";
  }
  const closesFrame = frame.parenDepth === 0 && state.frames.length > 1;
  if (closesFrame) state.frames.pop();
  else frame.parenDepth = Math.max(0, frame.parenDepth - 1);
  state.atWordStart = !closesFrame || frame.arithmetic === "command";
}

function advanceUnquotedChar(state: ShellQuoteTracker, text: string, index: number): number {
  const frame = currentShellFrame(state);
  const character = text[index] ?? "";
  if (character === "\n") {
    advanceNewlineState(state);
    return 1;
  }
  if (state.atWordStart && state.frames.length > 1 && /^c(?:\\\n)*a(?:\\\n)*s(?:\\\n)*e(?![\w.-])/.test(text.slice(index))) {
    state.refusal = "Shell parameters cannot follow a case inside $(...). Put the value in a variable before it.";
  }
  if (JOINED_OUTPUT.test(text.slice(index))) {
    state.refusal = "Shell parameters cannot follow >& and a file name that is not plain text. Use > file 2>&1 instead.";
  }
  if (character === "#" && state.atWordStart) {
    state.inComment = true;
    return 1;
  }
  if (frame.arithmetic === undefined && /^[<>]\((?!\()/.test(text.slice(index, index + 3))) return openParens(state);
  const pairAdvance = tryAdvanceUnquotedSpecialPair(state, frame, text, index);
  if (pairAdvance !== null) return pairAdvance;
  if (character === "'" || character === '"') {
    frame.quote = character === "'" ? "single" : "double";
    state.atWordStart = false;
    return 1;
  }
  if (character === ")") {
    closeParen(state, frame, text[index + 1]);
    return 1;
  }
  if (character === "(") frame.parenDepth += 1;
  state.atWordStart = WORD_BOUNDARY_CHARS.has(character);
  return 1;
}

/** Reads text where only the closing character and, except in single quotes, a backslash matter. */
function advanceLiteralChar(
  state: ShellQuoteTracker,
  frame: ShellContextFrame,
  character: string,
): number {
  if (character === "\\" && frame.quote !== "single") {
    state.escaped = true;
  } else if (frame.quote === "backtick") {
    if (character === "`") state.frames.pop();
  } else if (character === "'") {
    frame.quote = "none";
  }
  return 1;
}

function advanceEscapedChar(state: ShellQuoteTracker, frame: ShellContextFrame, character: string): number {
  state.escaped = false;
  if (character !== "\n") state.atWordStart = false;
  if (character === "'" && frame.quote === "ansiSingle") {
    state.refusal = "Shell parameters cannot follow a \\' inside $'...'. Some shells end the text there. Use double quotes instead.";
  }
  return 1;
}

function advanceQuoteStep(state: ShellQuoteTracker, text: string, index: number): number {
  const character = text[index] ?? "";
  if (character === "\n" && (state.activeHeredoc !== null || state.inComment)) {
    state.escaped = false;
    advanceNewlineState(state);
    return 1;
  }
  if (state.inComment) return 1;
  const frame = currentShellFrame(state);
  if (state.escaped) return advanceEscapedChar(state, frame, character);
  if (frame.quote === "quotedHeredoc") return 1;
  if (frame.quote === "single" || frame.quote === "ansiSingle" || frame.quote === "backtick") {
    return advanceLiteralChar(state, frame, character);
  }
  if (character === "\\") {
    state.escaped = true;
    return 1;
  }
  if (SPLIT_OPERATOR.test(text.slice(index))) {
    state.refusal = "Shell parameters cannot follow an operator that is split by a line break.";
  }
  const dollarAdvance = tryAdvanceDollar(state, text, index);
  if (dollarAdvance !== null) return dollarAdvance;
  if (character === "`") return openBackticks(state);
  if (frame.quote === "none") return advanceUnquotedChar(state, text, index);
  if (character === '"' && frame.quote === "double") frame.quote = "none";
  return 1;
}

/** Cmd.exe reads only double quotes and `^`, and each line starts outside quotes. */
function advanceCmdQuotes(state: ShellQuoteTracker, text: string): void {
  const frame = currentShellFrame(state);
  for (const character of text) {
    const isDouble = frame.quote === "double";
    if (character === "\n") frame.quote = "none";
    else if (character === '"' && !state.escaped) frame.quote = isDouble ? "none" : "double";
    state.escaped = character === "^" && !state.escaped && !isDouble;
  }
}

function advanceJsonQuotes(state: ShellQuoteTracker, text: string): void {
  const frame = currentShellFrame(state);
  for (const character of text) {
    const inString = frame.quote === "double";
    if (character === '"' && !state.escaped) frame.quote = inString ? "none" : "double";
    state.escaped = character === "\\" && !state.escaped && inString;
  }
}

/** Text in single quotes and a `\$` are safe, but not when the text calls eval or `sh -c` itself, as in `trap 'eval "$v"' EXIT`. */
function readsVariable({ escaped, lastCodeInText }: ShellQuoteTracker, frame: ShellContextFrame, index: number): boolean {
  if (frame.quote !== "single" && !escaped) return !/quoted/i.test(frame.quote);
  const { quotesCode, nestings, isAfterEquals } = frame.command ?? startCommand();
  return quotesCode || ((isAfterEquals || nestings.some(({ assignedAt }) => assignedAt !== undefined)) && index < lastCodeInText && isInCode(frame));
}

/** Where a text last has an eval or `sh -c`. */
function findLastCode(text: string): number {
  const word = startQuotedWord();
  let last = -1;
  for (const { 0: character, index } of text.matchAll(/\\\n|[^]/g)) {
    if (character.length > 1) word.text += "\n";
    else if (endsWithCode(word, character)) last = index;
  }
  return last;
}

/** Whether a line break can come before the `in` of a `for v in`. */
function waitsForIn(command: ShellCommand, text: string, index: number): boolean {
  if (!/^(?:for|select)$/.test(command.words[0] ?? "") || command.count !== (isBetweenWords(command) ? 2 : 1)) return false;
  command.hasIn ??= /^\s*in\s/.test(text.slice(index));
  return command.hasIn;
}

/** Whether the command goes on after a character that can end it, as in `2>&1`. */
function goesOn({ command }: ShellContextFrame, text: string, index: number): boolean {
  if (command === undefined) return false;
  const character = text[index];
  if (character === "\n") return waitsForIn(command, text, index);
  return (character === "&" && text[index + 1] === ">") || (/^[&|]$/.test(character) && /[<>]$/.test(command.tail));
}

/** Reads one step, and keeps what the check needs of the command that it is in. */
function advanceCommand(state: ShellQuoteTracker, text: string, index: number): number {
  const frame = enterFrame(state);
  const { quote } = frame;
  const { escaped, inComment } = state;
  if (text[index] === "$" && !inComment) followVariable(state, frame, text, index);
  const length = advanceQuoteStep(state, text, index);
  const read = text.slice(index, index + length);
  // The shell drops a backslash and the line break after it.
  const joinsLines = escaped ? read === "\n" : state.escaped && text[index + 1] === "\n";
  const isUnquoted = /none|backtick/.test(quote);
  const isPlain = isUnquoted && !escaped;
  if (state.inComment || (isPlain && /^[\n;&|()]$/.test(read) && !goesOn(frame, text, index))) frame.command = undefined;
  else if (!joinsLines && !/heredoc/i.test(quote)) readCommand(frame, read, isUnquoted && escaped ? "double" : quote);
  return length;
}

/** Follows the variables in a `${...}` that stays in the script. It can have quotes of its own, so they do not count. In single quotes and after a backslash it is plain text. */
function readMissing(state: ShellQuoteTracker, text: string): void {
  if (state.escaped || state.inComment || /single|quoted/i.test(currentShellFrame(state).quote)) advanceQuoteStateOverText(state, text);
  else if (state.runsText) {
    const frame = enterFrame(state);
    for (const { index } of text.matchAll(/\$/g)) followVariable(state, frame, text, index);
  }
}

function advanceQuoteStateOverText(state: ShellQuoteTracker, text: string): string {
  if (state.platform === "json") {
    advanceJsonQuotes(state, text);
    return text;
  }
  if (state.platform === "win32") {
    advanceCmdQuotes(state, text);
    return text;
  }
  spend(state, 10 * text.length);
  if (state.runsText) state.lastCodeInText = state.lastCode >= state.placeholder.end ? text.length : findLastCode(text);
  let index = 0;
  while (index < text.length) {
    const start = index;
    index += state.runsText ? advanceCommand(state, text, index) : advanceQuoteStep(state, text, index);
    const consumed = text.slice(start, index);
    if (state.activeHeredoc !== null && consumed !== "\n") state.lineBuffer += consumed;
    if ((state.activeHeredoc?.frameDepth ?? 1) > 1) state.substitutedText += consumed;
    if (consumed === ")") refuseJoinedEndWord(state);
  }
  return text;
}

function isLegacyParameterKey(value: string): boolean {
  if (value === "" || !/[A-Za-z_]/.test(value[0] ?? "")) return false;
  return [...value.slice(1)].every((character) => /[A-Za-z0-9_.-]/.test(character));
}

// Bare Go template actions, as in `docker inspect --format '{{with .X}}…{{else}}none{{end}}'`.
const GO_TEMPLATE_KEYWORDS = new Set(["else", "end", "break", "continue"]);

/** Whether `{{key}}` is a literal Go template keyword rather than a runbook parameter. */
export function isGoTemplateKeyword(key: string): boolean {
  return GO_TEMPLATE_KEYWORDS.has(key);
}

function isExecutionContextReference(value: string): boolean {
  return value !== "" && value[0]?.trim() !== "";
}

export class TemplateResolutionError extends Error {
  constructor(readonly missing: string[]) {
    super(`Runbook template is missing values for: ${missing.join(", ")}`);
    this.name = "TemplateResolutionError";
  }
}

export class TemplateResolver {
  private readonly lookups = new Map<string, LookupResult>();
  private readonly parameterDefinitions: Map<string, TemplateParameterDefinition>;
  private readonly globalDefinitions: Map<string, TemplateGlobalDefinition>;
  private readonly secureParams: Set<string>;
  private readonly secureGlobals: Set<string>;

  constructor(private readonly context: TemplateResolverContext) {
    const parameterDefinitions = context.parameterDefinitions ?? [];
    const globalDefinitions = context.globalDefinitions ?? [];
    this.parameterDefinitions = definitionsByKey(parameterDefinitions);
    this.globalDefinitions = definitionsByKey(globalDefinitions);
    this.secureParams = secureDefinitionKeys(
      context.secureParams,
      parameterDefinitions,
    );
    this.secureGlobals = secureDefinitionKeys(
      context.secureGlobals,
      globalDefinitions,
    );
  }

  resolve(
    template: string,
    options: TemplateResolutionOptions = {},
  ): TemplateResolutionResult {
    const missing: string[] = [];
    const references: string[] = [];
    const secureReferences: string[] = [];
    const preserveMissing = options.preserveMissing ?? true;
    const secureValueMode = options.secureValueMode ?? "raw";
    const shellPlatform = options.shellPlatform ?? (process.platform === "win32" ? "win32" : "posix");
    const shellRules = options.shellQuote === true ? shellPlatform : null;
    const quoteRules = options.jsonBody === true ? "json" : shellRules;

    const defaults = new Map<string, string>();
    const replaceLookup = (
      match: string,
      reference: string,
      lookup: LookupResult,
      quoteTracker: ShellQuoteTracker,
    ) => {
      addUnique(references, reference);

      if (!lookup.resolved && (quoteRules !== "json" || lookup.json === undefined)) {
        addUnique(missing, lookup.missingReference ?? reference);
        const kept = missingReplacement(match, preserveMissing);
        if (quoteRules === "posix") readMissing(quoteTracker, kept);
        return kept;
      }

      if (lookup.secure) {
        addUnique(secureReferences, reference);
      }

      let value = resolvedReplacement(reference, lookup, "raw");
      let shown = resolvedReplacement(reference, lookup, secureValueMode);
      if (lookup.fromDefaultValue === true) {
        const isShown = shown === value;
        const expand = (mode: TemplateSecureValueMode) => {
          const text = defaults.get(`${mode} ${reference}`) ??
            this.expandDefaultValueGlobals(lookup.value ?? "", { preserveMissing, secureValueMode: mode, references, secureReferences, missing });
          // A hidden default without quote rules is read only for its globals, so no copy of it stays in memory.
          defaults.set(`${mode} ${reference}`, quoteRules === null && !isShown ? "" : text);
          return text;
        };
        value = expand(quoteRules === null ? secureValueMode : "raw");
        if (isShown) shown = expand(secureValueMode);
      }
      if (quoteRules === null) return shown;
      // The checks read the real value, so the shown command is refused only when the real one is.
      const isHidden = shown !== value;
      if (isHidden) quoteTracker.hidden.add(reference);
      const text = lookup.raw === true ? advanceQuoteStateOverText(quoteTracker, value) : shellQuoteForContext(value, reference, quoteTracker, lookup.json);
      quoteTracker.shown = isHidden ? shown : null;
      return text;
    };

    const value = this.resolveTemplateSinglePass(template, replaceLookup, quoteRules);

    const warnings = missing.map(
      (reference) => `Missing template value: ${reference}`,
    );

    return {
      value,
      ok: missing.length === 0,
      missing,
      references,
      secureReferences,
      warnings,
    };
  }

  private resolveMatchedToken(
    kind: "legacy" | "context",
    match: string,
    reference: string,
    quoteState: ShellQuoteTracker,
    replaceLookup: (
      match: string,
      reference: string,
      lookup: LookupResult,
      quoteTracker: ShellQuoteTracker,
    ) => string,
    addText: (text: string) => string,
  ): string {
    if (kind === "legacy") {
      const isValid =
        isLegacyParameterKey(reference) &&
        (!isGoTemplateKeyword(reference) || this.hasParam(reference));
      if (isValid) {
        return replaceLookup(
          match,
          `params.${reference}`,
          this.lookupParam(reference),
          quoteState,
        );
      }
      return addText(match);
    }

    if (isExecutionContextReference(reference)) {
      const lookup = this.lookups.get(reference) ?? this.lookupReference(reference);
      this.lookups.set(reference, lookup);
      return replaceLookup(match, reference, lookup, quoteState);
    }

    return addText(match);
  }

  private resolveTemplateSinglePass(
    template: string,
    replaceLookup: (
      match: string,
      reference: string,
      lookup: LookupResult,
      quoteTracker: ShellQuoteTracker,
    ) => string,
    quoteRules: QuoteRules | null,
  ): string {
    const quoteState = createShellQuoteTracker(quoteRules ?? "json", template);
    const addText = (text: string) => (quoteRules === null ? text : advanceQuoteStateOverText(quoteState, text));
    let result = "";
    let shown = "";
    const add = (text: string) => {
      result += text;
      shown += quoteState.shown ?? text;
      requireFits(Math.max(result.length, shown.length));
      quoteState.shown = null;
    };
    const addLiteral = (start: number, end: number) => {
      quoteState.placeholder = { start, end };
      add(addText(template.slice(start, end)));
    };
    const unclosed = new Set<string>();
    let cursor = 0;

    while (cursor < template.length) {
      const next = findNextTemplateDelimiter(template, cursor);
      if (next === null) {
        addLiteral(cursor, template.length);
        break;
      }

      addLiteral(cursor, next.start);

      const end = unclosed.has(next.closing) ? -1 : template.indexOf(next.closing, next.start + 2);
      if (end < 0) {
        unclosed.add(next.closing);
        addLiteral(next.start, next.start + 2);
        cursor = next.start + 2;
        continue;
      }

      const tokenEnd = end + next.closing.length;
      const match = template.slice(next.start, tokenEnd);
      const reference = template.slice(next.start + 2, end).trim();
      quoteState.placeholder = { start: next.start, end: tokenEnd };
      add(this.resolveMatchedToken(next.kind, match, reference, quoteState, replaceLookup, addText));

      cursor = tokenEnd;
    }

    if (quoteState.variables.size === 0) return shown;
    requireNoUnsafeNameInCode(quoteState);
    requireNoIndexCommand(quoteState);
    requireNoAssignment(quoteState, joinWords(result));
    const assignments = [...quoteState.variables].filter(([reference]) => !quoteState.hidden.has(reference));
    return assignments.map(([, { name, value }]) => `${name}=${shellEscape(value)}\n`).join("") + shown;
  }

  resolveRequired(
    template: string,
    options: TemplateResolutionOptions = {},
  ): string {
    const result = this.resolve(template, options);
    if (!result.ok) {
      throw new TemplateResolutionError(result.missing);
    }
    return result.value;
  }

  private lookupReference(reference: string): LookupResult {
    const [namespace, ...path] = reference.split(".");

    if (namespace === "params") {
      return this.lookupParam(path.join("."));
    }

    if (namespace === "globals") {
      return this.lookupGlobal(path.join("."));
    }

    if (namespace === "steps") {
      return this.lookupStep(path, reference);
    }

    return {
      resolved: false,
      secure: false,
      missingReference: reference,
    };
  }

  private hasParam(key: string): boolean {
    return (
      this.parameterDefinitions.has(key) ||
      Object.hasOwn(this.context.params ?? {}, key)
    );
  }

  private expandDefaultValueGlobals(
    defaultValue: string,
    options: {
      preserveMissing: boolean;
      secureValueMode: TemplateSecureValueMode;
      references: string[];
      secureReferences: string[];
      missing: string[];
    },
  ): string {
    let { length } = defaultValue;
    return defaultValue.replace(
      DEFAULT_VALUE_GLOBAL_PATTERN,
      (match, rawKey: string) => {
        const key = rawKey.trimEnd();
        const reference = `globals.${key}`;
        addUnique(options.references, reference);
        const lookup = this.lookupGlobal(key);
        if (!lookup.resolved) {
          addUnique(options.missing, lookup.missingReference ?? reference);
          return missingReplacement(match, options.preserveMissing);
        }
        if (lookup.secure) addUnique(options.secureReferences, reference);
        const text = resolvedReplacement(reference, lookup, options.secureValueMode);
        length += text.length - match.length;
        requireFits(length);
        return text;
      },
    );
  }

  private lookupParam(key: string): LookupResult {
    const definition = this.parameterDefinitions.get(key);
    const runtimeValue = this.context.params?.[key];
    const value = runtimeValue ?? definition?.defaultValue;
    const secure = this.secureParams.has(key) || definition?.secure === true;
    const matchesAuthorDefault =
      definition?.defaultValue !== undefined &&
      (runtimeValue === undefined || runtimeValue === definition.defaultValue);

    return this.lookupScalarValue({
      value: value === undefined || value === "" || matchesAuthorDefault ? value : (this.context.wrapParamValue?.(value) ?? value),
      secure,
      raw: definition?.raw === true,
      fromDefaultValue: matchesAuthorDefault,
      missingReference: `params.${key}`,
      marker: getSecureRedactionMarker({ key, namespace: "params" }),
    });
  }

  private lookupGlobal(key: string): LookupResult {
    const definition = this.globalDefinitions.get(key);
    const runtimeValue = this.context.globals?.[key];
    const value = runtimeValue ?? definition?.value;
    const secure = this.secureGlobals.has(key) || definition?.secure === true;

    return this.lookupScalarValue({
      value,
      secure,
      raw: definition?.raw === true,
      missingReference: `globals.${key}`,
      marker: getSecureRedactionMarker({ key, namespace: "globals" }),
    });
  }

  private lookupStep(path: string[], reference: string): LookupResult {
    const [indexValue, ...valuePath] = path;
    if (indexValue.length === 0) {
      return { resolved: false, secure: false, missingReference: reference };
    }

    if (!/^\d+$/.test(indexValue)) {
      return { resolved: false, secure: false, missingReference: reference };
    }

    const stepIndex = Number(indexValue);
    const steps = this.stepsByRunbookOrder();
    if (stepIndex >= steps.length) {
      return {
        resolved: false,
        secure: false,
        missingReference: `steps.${indexValue}`,
      };
    }

    const step = steps[stepIndex];
    let value: unknown = step;
    if (valuePath.length > 0) {
      value = getPathValue(step, valuePath);
    }

    const scalarValue = stringifyTemplateValue(value);

    const lookup = this.lookupScalarValue({
      value: scalarValue === undefined ? undefined : (this.context.wrapStepValue?.(scalarValue) ?? scalarValue),
      secure: false,
      missingReference: reference,
    });
    return valuePath[0] === "structuredOutput" ? { ...lookup, json: JSON.stringify(value) } : lookup;
  }

  private lookupScalarValue(input: {
    value?: string;
    secure: boolean;
    raw?: boolean;
    fromDefaultValue?: boolean;
    missingReference: string;
    marker?: string;
  }): LookupResult {
    if (input.value === undefined) {
      return {
        resolved: false,
        secure: input.secure,
        raw: input.raw,
        missingReference: input.missingReference,
      };
    }

    return {
      resolved: true,
      value: input.value,
      secure: input.secure,
      raw: input.raw,
      fromDefaultValue: input.fromDefaultValue,
      marker: input.marker,
    };
  }

  private stepsByRunbookOrder(): TemplateStepOutputRecord[] {
    return [...(this.context.steps ?? [])].sort(compareRunbookOrder);
  }
}

export function resolveRunbookTemplate(
  template: string,
  context: TemplateResolverContext,
  options?: TemplateResolutionOptions,
): TemplateResolutionResult {
  return new TemplateResolver(context).resolve(template, options);
}

export function resolveRequiredRunbookTemplate(
  template: string,
  context: TemplateResolverContext,
  options?: TemplateResolutionOptions,
): string {
  return new TemplateResolver(context).resolveRequired(template, options);
}

const addUnique = (values: string[], value: string): void => {
  if (!values.includes(value)) {
    values.push(value);
  }
};

function definitionsByKey<TDefinition extends { key: string }>(
  definitions: TDefinition[],
): Map<string, TDefinition> {
  return new Map(
    definitions.map((definition) => [definition.key, definition]),
  );
}

interface SecureDefinition {
  key: string;
  secure?: boolean;
}

function secureDefinitionKeys(
  explicitSecureKeys: Iterable<string> | undefined,
  definitions: SecureDefinition[],
): Set<string> {
  const secureKeys = new Set(explicitSecureKeys ?? []);
  for (const definition of definitions) {
    if (definition.secure === true) secureKeys.add(definition.key);
  }
  return secureKeys;
}

function missingReplacement(match: string, preserveMissing: boolean): string {
  if (preserveMissing) return match;
  return "";
}

function resolvedReplacement(
  reference: string,
  lookup: LookupResult,
  secureValueMode: TemplateSecureValueMode,
): string {
  if (lookup.secure && secureValueMode === "placeholder") {
    return lookup.marker ?? `[secure:${reference}]`;
  }

  return lookup.value ?? lookup.json ?? "";
}

function compareRunbookOrder(
  left: TemplateStepOutputRecord,
  right: TemplateStepOutputRecord,
): number {
  if (left.order === right.order) return 0;
  if (left.order < right.order) return -1;
  return 1;
}

const getPathValue = (value: unknown, path: string[]): JsonValue | undefined => {
  let current = value;

  for (const segment of path) {
    if (current === null || current === undefined) {
      return undefined;
    }

    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      current = current[Number(segment)];
      continue;
    }

    if (isRecord(current) && segment in current) {
      current = current[segment];
      continue;
    }

    return undefined;
  }

  const parsed = jsonValueSchema.safeParse(current);
  return parsed.success ? parsed.data : undefined;
};

const stringifyTemplateValue = (value: unknown): string | undefined => {
  if (value === null || value === undefined) {
    return undefined;
  }

  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }

  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
};
