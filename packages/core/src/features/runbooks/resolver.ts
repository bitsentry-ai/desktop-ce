import type { JsonInputObject, JsonValue } from "../../shared/json";
import { jsonValueSchema } from '../../shared/json'
import { shellEscape } from "../agent-runtime/shared/ssh-journal-query-builder";
import { getSecureRedactionMarker } from "./redactor";
import { isRecord } from "../../shared/values";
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
  secure: boolean;
  raw?: boolean;
  fromDefaultValue?: boolean;
  marker?: string;
  missingReference?: string;
}

interface DefaultValueExpansion {
  value: string;
  hasSecurePlaceholder: boolean;
}

const DEFAULT_VALUE_GLOBAL_PATTERN = /\$\{\s*globals\.([^}]*)\}/g;

type ShellQuoteState = "none" | "single" | "double" | "ansiSingle" | "backtick" | "heredoc" | "quotedHeredoc";

interface ShellContextFrame {
  quote: ShellQuoteState;
  closingKind: "root" | "paren" | "test";
  parenDepth: number;
  arithmetic?: "expansion" | "command";
}

interface ShellHeredoc {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
  frameDepth: number;
}

interface ShellQuoteTracker {
  platform: "posix" | "win32";
  frames: ShellContextFrame[];
  escaped: boolean;
  inComment: boolean;
  atWordStart: boolean;
  refusal: string | null;
  pendingHeredocs: ShellHeredoc[];
  activeHeredoc: ShellHeredoc | null;
  lineBuffer: string;
  lineHoldsValue: boolean;
}

function createShellQuoteTracker(platform: "posix" | "win32"): ShellQuoteTracker {
  return {
    platform,
    frames: [{ quote: "none", closingKind: "root", parenDepth: 0 }],
    escaped: false,
    inComment: false,
    atWordStart: true,
    refusal: null,
    pendingHeredocs: [],
    activeHeredoc: null,
    lineBuffer: "",
    lineHoldsValue: false,
  };
}

function currentShellFrame(state: ShellQuoteTracker): ShellContextFrame {
  return state.frames[state.frames.length - 1] ?? { quote: "none", closingKind: "root", parenDepth: 0 };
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
  const nextLegacy = template.indexOf("{{", cursor);
  const nextContext = template.indexOf("${", cursor);
  if (nextLegacy >= 0 && (nextContext < 0 || nextLegacy < nextContext)) {
    return { start: nextLegacy, kind: "legacy", closing: "}}" };
  }
  if (nextContext >= 0) {
    return { start: nextContext, kind: "context", closing: "}" };
  }
  return null;
}

/** The script cannot take this parameter value safely, so nothing may run. The message says why. */
export class ShellParameterRefusal extends Error {
  override readonly name = "ShellParameterRefusal";
}

function escapeWindowsCmdValue(value: string, quoteState: ShellQuoteState, wasEscaped: boolean): string {
  if (wasEscaped) {
    throw new ShellParameterRefusal("Shell parameters cannot directly follow a ^ on Windows.");
  }
  if (/[\r\n]/.test(value)) {
    throw new ShellParameterRefusal("Shell parameter value must not contain newlines on Windows.");
  }
  if (value.includes("%")) {
    throw new ShellParameterRefusal("Shell parameter value must not contain % on Windows, because cmd.exe replaces %NAME% even inside quotes.");
  }
  const escaped = value.replace(/"/g, '""');
  return quoteState === "double" ? escaped : `"${escaped}"`;
}

function heredocLine(line: string, heredoc: ShellHeredoc): string {
  return heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
}

/** Shells compare the whole line, so other spaces or a carriage return make it an ordinary line. */
function endsHeredoc(line: string, heredoc: ShellHeredoc): boolean {
  return heredocLine(line, heredoc) === heredoc.delimiter;
}

function refuseHeredocDelimiter(line: string, heredoc: ShellHeredoc): void {
  if (endsHeredoc(line, heredoc)) {
    throw new ShellParameterRefusal(
      `Shell parameter value must not contain heredoc delimiter "${heredoc.delimiter}".`,
    );
  }
}

/** The last line is checked at its line break, because the template can add more text to it. */
function addValueToHeredoc(state: ShellQuoteTracker, heredoc: ShellHeredoc, quoted: string): void {
  const text = state.lineBuffer + quoted;
  const lines = (heredoc.quoted ? text : text.replace(/(\\[^\n])|\\\n/g, "$1")).split("\n");
  state.lineBuffer = lines.pop() ?? "";
  state.lineHoldsValue = true;
  for (const line of lines) refuseHeredocDelimiter(line, heredoc);
}

function requireWholeNumber(value: string): string {
  if (!/^-?(?:0|[1-9]\d*)$/.test(value)) {
    throw new ShellParameterRefusal("Shell parameter value in arithmetic must be a whole number without leading zeros.");
  }
  return value;
}

/** Dash reads `$'...'` as a plain single-quoted string, where `\'` would end it. */
const ANSI_QUOTE = "\\047";

function quoteForFrame(value: string, frame: ShellContextFrame, prefix: string): string {
  if (frame.arithmetic !== undefined) return requireWholeNumber(value);
  switch (frame.quote) {
    case "quotedHeredoc":
      return value;
    case "heredoc":
      return `${prefix}${value.replace(/([\\$`])/g, "\\$1")}`;
    case "backtick":
      throw new ShellParameterRefusal("Shell parameters cannot be used inside backticks. Use $(...) instead.");
    case "single":
      return shellEscape(value).slice(1, -1);
    case "ansiSingle":
      return `${prefix}${value.replace(/\\/g, "\\\\").replace(/'/g, ANSI_QUOTE)}`;
    case "double":
      return `${prefix}"${shellEscape(value)}"`;
    case "none":
      return `${prefix}${shellEscape(value)}`;
  }
}

function shellQuoteForContext(
  value: string,
  state: ShellQuoteTracker,
): string {
  const frame = currentShellFrame(state);
  const wasEscaped = state.escaped;
  state.escaped = false;

  if (state.platform === "win32") {
    return escapeWindowsCmdValue(value, frame.quote, wasEscaped);
  }
  if (state.refusal !== null) throw new ShellParameterRefusal(state.refusal);
  const text = state.inComment ? value.replace(/[\r\n]+/g, " ") : value;
  const quoted = quoteForFrame(text, frame, wasEscaped ? "\\" : "");
  state.atWordStart = false;
  if (state.activeHeredoc !== null) addValueToHeredoc(state, state.activeHeredoc, quoted);
  return quoted;
}

const WORD_BOUNDARY_CHARS = new Set([" ", "\t", "\n", ";", "|", "&", "("]);

/** The shell joins these lines first, so the two characters form one operator. */
const SPLIT_OPERATOR = /\$(?:\\\n)+[$('[{]|<(?:\\\n)+<|\[(?:\\\n)+\[|[(<>?*+@!](?:\\\n)+\(|[(|)](?:\\\n)+#/;

// The delimiter must end inside the text: what follows it could be a value, which the shell reads as part of it.
const HEREDOC_HEADER =
  /^<<(-?)[ \t]*((?:\\.|'[^'\n]*'|"[^"\\\n]*"|[^ \t\n;&|<>()`'"\\$])+)(?=[ \t\n;&|<>)])/;

/** Dash never matches a delimiter that has non-ASCII characters, but bash does. With a `]` it is a shift in `a[1<<2]=x`. */
const UNCLEAR_DELIMITER = /[\]\u0080-\uFFFF]/;

/** Bash 3.2, the `/bin/sh` of macOS, can take a quote or a `)` in these for the end of the `$(...)`. */
const COMMENT_OR_CASE = /^(?:#|c(?:\\\n)*a(?:\\\n)*s(?:\\\n)*e(?![\w.-]))/;

/** Bash expands the file name in `>&file` twice. Text after the last digit could be a value. */
const STREAMS_TO_FILE = /^>(?:\\\n)*&(?![ \t]*(?:\d+|-)[\s;&|()<>])/;

const TEST_START = /^\[\[(?=[\s();&|<>])/;
const TEST_END = /^\]\](?=[\s();&|<>])/;

const CONTINUED_LINE = /(?<!\\)(?:\\\\)*\\$/;

function parseHeredocHeader(text: string, frameDepth: number): { heredoc: ShellHeredoc; length: number } | null {
  const [header, dash, word] = HEREDOC_HEADER.exec(text) ?? [];
  if (header === undefined || UNCLEAR_DELIMITER.test(word)) return null;
  return {
    heredoc: {
      delimiter: word.replace(/\\(.)|'([^']*)'|"([^"]*)"/g, "$1$2$3"),
      quoted: /[\\'"]/.test(word),
      stripTabs: dash === "-",
      frameDepth,
    },
    length: header.length,
  };
}

function openNextHeredoc(state: ShellQuoteTracker): void {
  const next = state.pendingHeredocs.shift();
  state.activeHeredoc = next ?? null;
  state.lineBuffer = "";
  if (next === undefined) return;
  if (next.frameDepth > 1 || state.frames.length > 1) {
    state.refusal = "Shell parameters cannot follow a heredoc inside $(...), [[ ]] or a pattern. Put the value in a variable before it.";
  }
  state.frames.push({
    quote: next.quoted ? "quotedHeredoc" : "heredoc",
    closingKind: "root",
    parenDepth: 0,
  });
}

function advanceNewlineState(state: ShellQuoteTracker): void {
  if (currentShellFrame(state).arithmetic !== undefined) {
    state.refusal = "Shell parameters cannot follow a line break inside $((...)).";
  }
  const heredoc = state.activeHeredoc;
  if (heredoc !== null && !heredoc.quoted && CONTINUED_LINE.test(state.lineBuffer)) {
    state.lineBuffer = state.lineBuffer.slice(0, -1);
    if (heredoc.delimiter.startsWith(heredocLine(state.lineBuffer, heredoc))) {
      state.refusal = "Shell parameters cannot follow a continued end word in a heredoc.";
    }
    return;
  }
  state.inComment = false;
  state.atWordStart = true;
  if (heredoc === null) {
    openNextHeredoc(state);
    return;
  }
  const line = state.lineBuffer;
  if (state.lineHoldsValue) refuseHeredocDelimiter(line, heredoc);
  state.lineBuffer = "";
  state.lineHoldsValue = false;
  if (!endsHeredoc(line, heredoc)) return;
  if (state.frames.length > heredoc.frameDepth + 1) {
    state.refusal = "Shell parameters cannot follow a heredoc that ends inside $(...).";
  }
  state.frames.length = heredoc.frameDepth;
  openNextHeredoc(state);
}

function openParens(state: ShellQuoteTracker, arithmetic?: "expansion"): number {
  state.frames.push({ quote: "none", closingKind: "paren", parenDepth: 0, arithmetic });
  state.atWordStart = true;
  return 2;
}

/** Reads the `$` forms that mean the same in unquoted text, double quotes and heredocs. */
function tryAdvanceDollar(
  state: ShellQuoteTracker,
  frame: ShellContextFrame,
  text: string,
  index: number,
): number | null {
  if (text[index] !== "$") return null;
  const next = text[index + 1];
  state.atWordStart = false;
  if (next === "$") return 2;
  if (next === "(") return openParens(state, text[index + 2] === "(" ? "expansion" : undefined);
  if (next === "[") {
    state.refusal = "Shell parameters cannot follow $[...]. Use $((...)) instead.";
  }
  if (next === undefined && frame.quote !== "double") {
    state.refusal = "Shell parameters cannot directly follow a $.";
  }
  return null;
}

function openBackticks(state: ShellQuoteTracker): number {
  state.atWordStart = false;
  state.frames.push({ quote: "backtick", closingKind: "root", parenDepth: 0 });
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
    state.frames.push({ quote: "none", closingKind: "paren", parenDepth: 0, arithmetic: "command" });
    return 1;
  }
  // `!((` is arithmetic, so its parentheses are read on their own.
  if (frame.arithmetic === undefined && /^(?:[<>]\(|[?*+@!]\((?!\())/.test(text.slice(index, index + 3))) return openParens(state);
  if (character !== "<" || next !== "<") return null;
  if (frame.arithmetic === "command") {
    state.refusal = "Shell parameters cannot follow << inside ((...)). Use $((...)) instead.";
  }
  if (frame.arithmetic !== undefined) return null;
  if (text[index + 2] === "<") return 3;
  const parsed = parseHeredocHeader(text.slice(index), state.frames.length);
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
  const closesFrame = frame.closingKind === "paren" && frame.parenDepth === 0;
  if (next === "#" && (!closesFrame || frame.arithmetic === "command")) {
    state.refusal = "Shell parameters cannot follow a # right after ). Put a space before the #.";
  }
  if (frame.arithmetic === "expansion" && frame.parenDepth === 1 && next !== ")") {
    state.refusal = "Shell parameters cannot follow $((...) without a second ) right after it. Put a space between the two (.";
  }
  if (closesFrame) state.frames.pop();
  else frame.parenDepth -= 1;
  state.atWordStart = !closesFrame || frame.arithmetic === "command";
}

/** Bash reads `#` and `<<` as text in some places inside `[[ ]]`. */
function tryAdvanceTest(state: ShellQuoteTracker, frame: ShellContextFrame, text: string): number | null {
  if (!state.atWordStart) return null;
  if (TEST_START.test(text)) {
    state.frames.push({ quote: "none", closingKind: "test", parenDepth: 0 });
  } else if (frame.closingKind === "test" && frame.parenDepth === 0 && TEST_END.test(text)) {
    state.frames.pop();
  } else {
    return null;
  }
  state.atWordStart = false;
  return 2;
}

function advanceUnquotedChar(state: ShellQuoteTracker, text: string, index: number): number {
  const frame = currentShellFrame(state);
  const character = text[index] ?? "";
  if (character === "\n") {
    advanceNewlineState(state);
    return 1;
  }
  if (STREAMS_TO_FILE.test(text.slice(index))) {
    state.refusal = "Shell parameters cannot follow >& with a file name. Use > file 2>&1 instead.";
  }
  if (state.atWordStart && state.frames.length > 1 && COMMENT_OR_CASE.test(text.slice(index))) {
    state.refusal = "Shell parameters cannot follow a comment or a case inside $(...), [[ ]] or a pattern. Put the value in a variable before it.";
  }
  if (character === "#" && /[(|]/.test(text[index - 1] ?? "")) {
    state.refusal = "Shell parameters cannot follow a # right after ( or |. Put the value in a variable before it.";
  }
  if (character === "#" && state.atWordStart) {
    state.inComment = true;
    return 1;
  }
  const pairAdvance = tryAdvanceTest(state, frame, text.slice(index)) ?? tryAdvanceUnquotedSpecialPair(state, frame, text, index);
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

function advanceQuoteStep(state: ShellQuoteTracker, text: string, index: number): number {
  const character = text[index] ?? "";
  if (character === "\n" && (state.activeHeredoc !== null || state.inComment)) {
    state.escaped = false;
    advanceNewlineState(state);
    return 1;
  }
  if (state.inComment) return 1;
  if (state.escaped) {
    state.escaped = false;
    if (character !== "\n") state.atWordStart = false;
    return 1;
  }
  const frame = currentShellFrame(state);
  if (frame.quote === "quotedHeredoc") return 1;
  if (frame.quote === "single" || frame.quote === "ansiSingle" || frame.quote === "backtick") {
    return advanceLiteralChar(state, frame, character);
  }
  if (character === "\\") {
    state.escaped = true;
    return 1;
  }
  const dollarAdvance = tryAdvanceDollar(state, frame, text, index);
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

function advanceQuoteStateOverText(state: ShellQuoteTracker, text: string): string {
  if (state.platform === "win32") {
    advanceCmdQuotes(state, text);
    return text;
  }
  let index = 0;
  let portable = "";
  while (index < text.length) {
    const endsStringInDash =
      state.escaped && currentShellFrame(state).quote === "ansiSingle" && text[index] === "'";
    const start = index;
    index += advanceQuoteStep(state, text, index);
    const consumed = text.slice(start, index);
    if (state.activeHeredoc !== null && consumed !== "\n") state.lineBuffer += consumed;
    portable += endsStringInDash ? ANSI_QUOTE.slice(1) : consumed;
  }
  return portable;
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
    const shellQuote = options.shellQuote === true;
    const shellPlatform = options.shellPlatform ?? (process.platform === "win32" ? "win32" : "posix");

    const replaceLookup = (
      match: string,
      reference: string,
      lookup: LookupResult,
      quoteTracker: ShellQuoteTracker,
    ) => {
      addUnique(references, reference);

      if (!lookup.resolved) {
        addUnique(missing, lookup.missingReference ?? reference);
        return missingReplacement(match, preserveMissing);
      }

      if (lookup.secure) {
        addUnique(secureReferences, reference);
      }

      let rawValue = resolvedReplacement(reference, lookup, secureValueMode);
      const paramIsPlaceholder = lookup.secure && secureValueMode === "placeholder";
      let hasSecurePlaceholder = paramIsPlaceholder;
      if (lookup.fromDefaultValue === true) {
        const expanded = this.expandDefaultValueGlobals(lookup.value ?? "", {
          preserveMissing,
          secureValueMode,
          references,
          secureReferences,
          missing,
        });
        if (!paramIsPlaceholder) {
          rawValue = expanded.value;
          hasSecurePlaceholder = expanded.hasSecurePlaceholder;
        }
      }
      if (shellQuote && lookup.raw !== true && !hasSecurePlaceholder) {
        return shellQuoteForContext(rawValue, quoteTracker);
      }
      return shellQuote ? advanceQuoteStateOverText(quoteTracker, rawValue) : rawValue;
    };

    const value = this.resolveTemplateSinglePass(template, replaceLookup, shellQuote ? shellPlatform : null);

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
      return replaceLookup(
        match,
        reference,
        this.lookupReference(reference),
        quoteState,
      );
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
    shell: "posix" | "win32" | null,
  ): string {
    const quoteState = createShellQuoteTracker(shell ?? "posix");
    if (SPLIT_OPERATOR.test(template)) {
      quoteState.refusal = "Shell parameters cannot be used in a script with an operator that is split by a line break.";
    }
    const addText = (text: string) => (shell === null ? text : advanceQuoteStateOverText(quoteState, text));
    let result = "";
    let cursor = 0;

    while (cursor < template.length) {
      const next = findNextTemplateDelimiter(template, cursor);
      if (next === null) {
        result += addText(template.slice(cursor));
        break;
      }

      result += addText(template.slice(cursor, next.start));

      const end = template.indexOf(next.closing, next.start + 2);
      if (end < 0) {
        result += addText(template.slice(next.start, next.start + 2));
        cursor = next.start + 2;
        continue;
      }

      const tokenEnd = end + next.closing.length;
      const match = template.slice(next.start, tokenEnd);
      const reference = template.slice(next.start + 2, end).trim();
      result += this.resolveMatchedToken(
        next.kind,
        match,
        reference,
        quoteState,
        replaceLookup,
        addText,
      );

      cursor = tokenEnd;
    }

    return result;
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
  ): DefaultValueExpansion {
    if (!defaultValue.includes("${")) {
      return { value: defaultValue, hasSecurePlaceholder: false };
    }
    let hasSecurePlaceholder = false;
    const value = defaultValue.replace(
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
        if (lookup.secure) {
          addUnique(options.secureReferences, reference);
          if (options.secureValueMode === "placeholder") {
            hasSecurePlaceholder = true;
          }
        }
        return resolvedReplacement(reference, lookup, options.secureValueMode);
      },
    );
    return { value, hasSecurePlaceholder };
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
      value,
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

    return this.lookupScalarValue({
      value: scalarValue,
      secure: false,
      missingReference: reference,
    });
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

  return lookup.value ?? "";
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
