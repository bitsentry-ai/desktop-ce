import { SecureRedactor } from "../redactor";
import {
  getSecureRedactionMarker,
  type SecureValueDescriptor,
} from "../redactor";
import type {
  RunbookActionParameter,
  RunbookActionRecord,
  RunbookExecutionRecord,
  RunbookTriggerContext,
  RunbookExecutionSnapshot,
} from "../runbooks.schemas";

export interface SecureParameterLike {
  key: string;
  secure?: boolean;
}

export type SecureValueDefinitionLike = SecureParameterLike;
export type ExecutionParameterValues = Record<string, string>;

export interface CreateExecutionSessionStateInput {
  executionId: string;
  runbookId: string;
  runbookRevisionNumber: number;
  incidentThreadId?: string | null;
  runbookTitle: string;
  status: RunbookExecutionRecord["status"];
  startedAt: string;
  idleTimeoutMinutes?: number;
  parameterValues: ExecutionParameterValues;
  source: RunbookExecutionRecord["source"];
  triggerContext?: RunbookTriggerContext;
  actions: Array<
    Pick<RunbookActionRecord, "id" | "type" | "title"> & { order?: number }
  >;
  parameterDefinitions: Iterable<Pick<RunbookActionParameter, "key" | "secure">>;
  globals: Record<string, string>;
  globalDefinitions: Iterable<SecureValueDefinitionLike>;
  loginSecrets?: readonly string[];
}

export interface ExecutionSessionStateLike {
  parameterValues: ExecutionParameterValues;
  redactedParameterValues: ExecutionParameterValues;
  secureParameterKeys: Set<string>;
  secureGlobalKeys: Set<string>;
  redactor: SecureRedactor;
  snapshot: RunbookExecutionRecord;
  idleTimeoutMs?: number;
}

function collectSecureValueKeysFromDefinitions(
  definitions: Iterable<SecureValueDefinitionLike>,
): Set<string> {
  const secureKeys = new Set<string>();

  for (const definition of definitions) {
    if (definition.secure === true) {
      secureKeys.add(definition.key);
    }
  }

  return secureKeys;
}

const octalByte = (byte: number): string => `\\${byte.toString(8).padStart(3, "0")}`;

/** How `$'...'` writes a character that has no plain form there. */
function escapeAnsiC(character: string): string {
  if (character === "'" || character === "\\") return `\\${character}`;
  const code = character.charCodeAt(0);
  if (code === 0x1b) return "\\E";
  return code >= 7 && code <= 13 ? `\\${"abtnvfr"[code - 7]}` : octalByte(code);
}

/** Bash can write each byte of a letter outside ASCII on its own. */
function writeNonAscii(text: string, write: (byte: number) => string): string {
  return text.replace(/[\u0080-\uffff]+/g, (letters) => {
    const written = [...new TextEncoder().encode(letters)].map(write).join("");
    return new TextDecoder().decode(Uint8Array.from(written, (character) => character.charCodeAt(0)));
  });
}

/** How bash writes a value in `set -x` output, in errors and in `export -p`: in quotes, in `$'...'`, or as a pattern or regex in `[[ ]]`. */
function buildBashTraceForms(value: string): string[] {
  const ansiC = value.replace(/[^ -~\u0080-\uffff]|['\\]/g, escapeAnsiC);
  return [
    ansiC,
    writeNonAscii(ansiC, octalByte),
    // On macOS, only these bytes count as control characters.
    writeNonAscii(ansiC, (byte) => (byte <= 0x9f || byte === 0xad ? octalByte(byte) : String.fromCharCode(byte))),
    value.replaceAll("'", "'\\''"),
    value.replace(/["$\\`]/g, "\\$&"),
    value.replace(/[$()*+.?[\\^{|]/g, "\\$&"),
    value.replace(/[^]/gu, "\\$&"),
    writeNonAscii(value.replace(/[^\u0080-\uffff]/g, "\\$&"), (byte) => `\\${String.fromCharCode(byte)}`),
  ];
}

/** The other forms in which a secret can stand in output: in a URL, a shell command, bash output or JSON, or without the line break around it. */
export function buildDerivedSecureValues(value: string): string[] {
  const inJson = JSON.stringify(value).slice(1, -1);
  // A result can hold JSON as text inside other JSON.
  const derived = new Set([value.trim(), inJson, JSON.stringify(inJson).slice(1, -1), value.replaceAll("'", "'\"'\"'"), ...buildBashTraceForms(value)]);

  for (const encode of [encodeURIComponent, encodeURI]) {
    try {
      derived.add(encode(value));
    } catch {
      // Ignore values the URL encoder cannot represent.
    }
  }

  derived.delete(value);
  return [...derived];
}

function buildSecureValueDescriptors(
  namespace: SecureValueDescriptor["namespace"],
  entries: Iterable<readonly [key: string, value: string | undefined]>,
): SecureValueDescriptor[] {
  return [...entries].flatMap(([key, value]) => {
    if (value === undefined || value.length === 0) return [];
    return [{ key, namespace, value, derivedValues: buildDerivedSecureValues(value) }];
  });
}

function redactParameterValues(
  parameterValues: ExecutionParameterValues,
  secureParameterKeys: Set<string>,
  redactor: SecureRedactor,
): ExecutionParameterValues {
  const redacted = redactor.redact({ ...parameterValues });

  for (const key of secureParameterKeys) {
    if (Object.hasOwn(parameterValues, key)) {
      redacted[key] = getSecureRedactionMarker({
        key,
        namespace: "params",
      });
    }
  }

  return redacted;
}

export function buildInitialExecutionSteps(
  actions: CreateExecutionSessionStateInput["actions"],
): RunbookExecutionRecord["steps"] {
  return actions.map((action, index) => ({
    actionId: action.id,
    order: action.order ?? index + 1,
    type: action.type,
    title: action.title,
    status: "pending",
  }));
}

interface InitialExecutionSnapshotInput {
  executionId: string;
  runbookId: string;
  runbookRevisionNumber: number;
  incidentThreadId?: string | null;
  runbookTitle: string;
  status: RunbookExecutionRecord["status"];
  startedAt: string;
  idleTimeoutMinutes?: number;
  parameterValues?: Record<string, string>;
  source: RunbookExecutionRecord["source"];
  triggerContext?: RunbookTriggerContext;
  steps: RunbookExecutionSnapshot["steps"];
}

export function createInitialExecutionSnapshot(
  input: InitialExecutionSnapshotInput & Pick<RunbookExecutionRecord, "steps">,
): RunbookExecutionRecord;
export function createInitialExecutionSnapshot(
  input: InitialExecutionSnapshotInput,
): RunbookExecutionSnapshot;
export function createInitialExecutionSnapshot(
  input: InitialExecutionSnapshotInput,
): RunbookExecutionSnapshot {
  const snapshot: RunbookExecutionSnapshot = {
    executionId: input.executionId,
    runbookId: input.runbookId,
    runbookRevisionNumber: input.runbookRevisionNumber,
    runbookTitle: input.runbookTitle,
    status: input.status,
    snapshotVersion: 1,
    startedAt: input.startedAt,
    idleTimeoutMinutes: input.idleTimeoutMinutes,
    lastActivityAt: input.startedAt,
    parameterValues: input.parameterValues,
    source: input.source,
    steps: input.steps,
  };

  if (input.incidentThreadId !== null && input.incidentThreadId !== undefined) {
    snapshot.incidentThreadId = input.incidentThreadId;
  }

  if (input.triggerContext !== undefined) {
    snapshot.triggerContext = input.triggerContext;
  }

  return snapshot;
}

function idleTimeoutMinutesToMs(
  idleTimeoutMinutes: number | undefined,
  millisecondsPerMinute = 60_000,
): number | undefined {
  if (typeof idleTimeoutMinutes === "number" && idleTimeoutMinutes > 0) {
    return idleTimeoutMinutes * millisecondsPerMinute;
  }

  return undefined;
}

export function createExecutionSessionState(
  input: CreateExecutionSessionStateInput,
): ExecutionSessionStateLike {
  const secureParameterKeys = collectSecureValueKeysFromDefinitions(
    input.parameterDefinitions,
  );
  const secureGlobalKeys = collectSecureValueKeysFromDefinitions(
    input.globalDefinitions,
  );
  const redactor = new SecureRedactor([
    ...buildSecureValueDescriptors("params", [...secureParameterKeys].map((key) => [key, input.parameterValues[key]])),
    ...buildSecureValueDescriptors("globals", [...secureGlobalKeys].map((key) => [key, input.globals[key]])),
    ...buildSecureValueDescriptors("custom", (input.loginSecrets ?? []).map((value) => ["login", value])),
  ]);
  const redactedParameterValues = redactParameterValues(
    input.parameterValues,
    secureParameterKeys,
    redactor,
  );
  const snapshot = createInitialExecutionSnapshot({
    executionId: input.executionId,
    runbookId: input.runbookId,
    runbookRevisionNumber: input.runbookRevisionNumber,
    incidentThreadId: input.incidentThreadId,
    runbookTitle: input.runbookTitle,
    status: input.status,
    startedAt: input.startedAt,
    idleTimeoutMinutes: input.idleTimeoutMinutes,
    parameterValues: redactedParameterValues,
    source: input.source,
    triggerContext: input.triggerContext,
    steps: buildInitialExecutionSteps(input.actions),
  });

  return {
    parameterValues: input.parameterValues,
    redactedParameterValues,
    secureParameterKeys,
    secureGlobalKeys,
    redactor,
    snapshot,
    idleTimeoutMs: idleTimeoutMinutesToMs(input.idleTimeoutMinutes),
  };
}
