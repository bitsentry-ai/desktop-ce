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

type ShellQuoteState = "none" | "single" | "double" | "ansiSingle" | "heredoc" | "quotedHeredoc";

interface ShellContextFrame {
  quote: ShellQuoteState;
  closingKind: "root" | "paren" | "backtick";
  parenDepth: number;
  arithmetic?: "expansion" | "command";
}

interface ShellHeredoc {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

interface ShellQuoteTracker {
  frames: ShellContextFrame[];
  escaped: boolean;
  inComment: boolean;
  atWordStart: boolean;
  refusal: string | null;
  pendingHeredocs: ShellHeredoc[];
  activeHeredoc: (ShellHeredoc & { frameDepth: number }) | null;
  lineBuffer: string;
  lineHoldsValue: boolean;
}

function createShellQuoteTracker(): ShellQuoteTracker {
  return {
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

function escapeWindowsCmdValue(value: string, quoteState: ShellQuoteState): string {
  if (/[\r\n]/.test(value)) {
    throw new Error("Shell parameter value must not contain newlines on Windows.");
  }
  const escaped = value.replace(/%/g, "%%").replace(/"/g, '""');
  return quoteState === "double" ? escaped : `"${escaped}"`;
}

/** Shells compare the whole line, so other spaces or a carriage return make it an ordinary line. */
function endsHeredoc(line: string, heredoc: ShellHeredoc): boolean {
  return (heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter;
}

function refuseHeredocDelimiter(lines: string, heredoc: ShellHeredoc): void {
  if (lines.split("\n").some((line) => endsHeredoc(line, heredoc))) {
    throw new Error(
      `Shell parameter value must not contain heredoc delimiter "${heredoc.delimiter}".`,
    );
  }
}

function requireWholeNumber(value: string): string {
  if (!/^-?\d+$/.test(value)) {
    throw new Error("Shell parameter value in arithmetic must be a whole number.");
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
    case "single":
      return value.replace(/'/g, "'\"'\"'");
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
  platform: "posix" | "win32",
): string {
  const frame = currentShellFrame(state);
  const wasEscaped = state.escaped;
  state.escaped = false;

  if (platform === "win32") {
    return escapeWindowsCmdValue(value, frame.quote);
  }
  if (state.inComment) {
    return value.replace(/[\r\n]+/g, " ");
  }
  if (state.refusal !== null) throw new Error(state.refusal);
  const quoted = quoteForFrame(value, frame, wasEscaped ? "\\" : "");
  if (state.activeHeredoc !== null) {
    refuseHeredocDelimiter(state.lineBuffer + value, state.activeHeredoc);
    state.lineHoldsValue = true;
    const lines = state.lineBuffer + quoted;
    state.lineBuffer = lines.slice(lines.lastIndexOf("\n") + 1);
  }
  return quoted;
}

const WORD_BOUNDARY_CHARS = new Set([" ", "\t", "\r", "\n", ";", "|", "&", "(", "{"]);

// The delimiter must end inside the text: what follows it could be a value, which the shell reads as part of it.
const HEREDOC_HEADER =
  /^<<(-?)[ \t]*((?:\\.|'[^'\n]*'|"[^"\\\n]*"|[^ \t\n;&|<>()`'"\\$])+)(?=[ \t\n;&|<>)])/;

/** Dash never matches a delimiter that has such characters, but bash does. */
const NON_ASCII = /[\u0080-\uFFFF]/;

const CONTINUED_LINE = /(?<!\\)(?:\\\\)*\\$/;

function parseHeredocHeader(text: string): { heredoc: ShellHeredoc; length: number } | null {
  const [header, dash, word] = HEREDOC_HEADER.exec(text) ?? [];
  if (header === undefined || NON_ASCII.test(word)) return null;
  return {
    heredoc: {
      delimiter: word.replace(/\\(.)|'([^']*)'|"([^"]*)"/g, "$1$2$3"),
      quoted: /[\\'"]/.test(word),
      stripTabs: dash === "-",
    },
    length: header.length,
  };
}

function openNextHeredoc(state: ShellQuoteTracker): void {
  const next = state.pendingHeredocs.shift();
  state.activeHeredoc = next === undefined ? null : { ...next, frameDepth: state.frames.length };
  state.lineBuffer = "";
  if (next === undefined) return;
  state.frames.push({
    quote: next.quoted ? "quotedHeredoc" : "heredoc",
    closingKind: "root",
    parenDepth: 0,
  });
}

function advanceNewlineState(state: ShellQuoteTracker): void {
  state.inComment = false;
  state.atWordStart = true;
  const heredoc = state.activeHeredoc;
  if (heredoc === null) {
    openNextHeredoc(state);
    return;
  }
  if (!heredoc.quoted && CONTINUED_LINE.test(state.lineBuffer)) {
    state.lineBuffer = state.lineBuffer.slice(0, -1);
    return;
  }
  const line = state.lineBuffer;
  if (state.lineHoldsValue) refuseHeredocDelimiter(line, heredoc);
  state.lineBuffer = "";
  state.lineHoldsValue = false;
  if (!endsHeredoc(line, heredoc)) return;
  state.frames.length = heredoc.frameDepth;
  openNextHeredoc(state);
}

function openCommandSubstitution(state: ShellQuoteTracker, text: string, index: number): number {
  state.frames.push({
    quote: "none",
    closingKind: "paren",
    parenDepth: 0,
    arithmetic: text[index + 2] === "(" ? "expansion" : undefined,
  });
  state.atWordStart = true;
  return 2;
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
  if (character === "$" && next === "(") return openCommandSubstitution(state, text, index);
  if (character === "(" && next === "(" && frame.arithmetic === undefined) {
    state.frames.push({ quote: "none", closingKind: "paren", parenDepth: 0, arithmetic: "command" });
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

function advanceParenDepth(state: ShellQuoteTracker, frame: ShellContextFrame, character: string): void {
  if (frame.closingKind !== "paren") return;
  if (character === "(") {
    frame.parenDepth += 1;
    return;
  }
  if (character !== ")") return;
  if (frame.parenDepth === 0) {
    state.frames.pop();
  } else {
    frame.parenDepth -= 1;
  }
}

function advanceUnquotedChar(state: ShellQuoteTracker, text: string, index: number): number {
  const frame = currentShellFrame(state);
  const character = text[index] ?? "";
  if (character === "\n") {
    advanceNewlineState(state);
    return 1;
  }
  if (character === "#" && state.atWordStart) {
    state.inComment = true;
    return 1;
  }
  if (character === "\\") {
    state.escaped = true;
    state.atWordStart = false;
    return 1;
  }
  const pairAdvance = tryAdvanceUnquotedSpecialPair(state, frame, text, index);
  if (pairAdvance !== null) return pairAdvance;
  if (character === "`") {
    if (frame.closingKind === "backtick") state.frames.pop();
    else state.frames.push({ quote: "none", closingKind: "backtick", parenDepth: 0 });
    state.atWordStart = true;
    return 1;
  }
  if (character === "'" || character === '"') {
    frame.quote = character === "'" ? "single" : "double";
    state.atWordStart = false;
    return 1;
  }
  advanceParenDepth(state, frame, character);
  state.atWordStart = WORD_BOUNDARY_CHARS.has(character);
  return 1;
}

function advanceDoubleQuotedChar(state: ShellQuoteTracker, text: string, index: number): number {
  const frame = currentShellFrame(state);
  const character = text[index] ?? "";
  const next = text[index + 1] ?? "";
  if (character === "\\") {
    state.escaped = true;
    return 1;
  }
  if (character === "$" && next === "(") return openCommandSubstitution(state, text, index);
  if (character === "`") {
    state.frames.push({ quote: "none", closingKind: "backtick", parenDepth: 0 });
    state.atWordStart = true;
    return 1;
  }
  if (character === '"' && frame.quote === "double") {
    frame.quote = "none";
  }
  return 1;
}

function advanceSingleQuotedChar(
  state: ShellQuoteTracker,
  frame: ShellContextFrame,
  character: string,
): number {
  if (frame.quote === "ansiSingle" && character === "\\") {
    state.escaped = true;
  } else if (character === "'") {
    frame.quote = "none";
  }
  return 1;
}

function advanceQuoteStep(state: ShellQuoteTracker, text: string, index: number): number {
  const character = text[index] ?? "";
  if (state.activeHeredoc !== null && character === "\n") {
    state.escaped = false;
    advanceNewlineState(state);
    return 1;
  }
  if (state.inComment) {
    if (character === "\n") advanceNewlineState(state);
    return 1;
  }
  if (state.escaped) {
    state.escaped = false;
    return 1;
  }
  const frame = currentShellFrame(state);
  if (frame.quote === "single" || frame.quote === "ansiSingle") {
    return advanceSingleQuotedChar(state, frame, character);
  }
  if (frame.quote === "quotedHeredoc") return 1;
  if (frame.quote === "double" || frame.quote === "heredoc") {
    return advanceDoubleQuotedChar(state, text, index);
  }
  return advanceUnquotedChar(state, text, index);
}

function advanceQuoteStateOverText(state: ShellQuoteTracker, text: string): string {
  let index = 0;
  let portable = "";
  while (index < text.length) {
    const endsStringInDash =
      state.escaped && currentShellFrame(state).quote === "ansiSingle" && text[index] === "'";
    const start = index;
    index += advanceQuoteStep(state, text, index);
    const consumed = text.slice(start, index);
    if (state.activeHeredoc !== null && consumed !== "\n") state.lineBuffer += consumed;
    portable += endsStringInDash ? "047" : consumed;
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
        return shellQuoteForContext(rawValue, quoteTracker, shellPlatform);
      }
      quoteTracker.escaped = false;
      return rawValue;
    };

    const value = this.resolveTemplateSinglePass(template, replaceLookup, shellQuote && shellPlatform === "posix");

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
      advanceQuoteStateOverText(quoteState, match);
      return match;
    }

    if (isExecutionContextReference(reference)) {
      return replaceLookup(
        match,
        reference,
        this.lookupReference(reference),
        quoteState,
      );
    }

    advanceQuoteStateOverText(quoteState, match);
    return match;
  }

  private resolveTemplateSinglePass(
    template: string,
    replaceLookup: (
      match: string,
      reference: string,
      lookup: LookupResult,
      quoteTracker: ShellQuoteTracker,
    ) => string,
    forPosixShell: boolean,
  ): string {
    const quoteState = createShellQuoteTracker();
    let result = "";
    let cursor = 0;

    while (cursor < template.length) {
      const next = findNextTemplateDelimiter(template, cursor);
      if (next === null) {
        const rest = template.slice(cursor);
        advanceQuoteStateOverText(quoteState, rest);
        result += rest;
        break;
      }

      const prefix = template.slice(cursor, next.start);
      const portablePrefix = advanceQuoteStateOverText(quoteState, prefix);
      result += forPosixShell ? portablePrefix : prefix;

      const end = template.indexOf(next.closing, next.start + 2);
      if (end < 0) {
        const opener = template.slice(next.start, next.start + 2);
        result += opener;
        advanceQuoteStateOverText(quoteState, opener);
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
