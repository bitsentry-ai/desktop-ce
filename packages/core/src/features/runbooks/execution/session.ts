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

const ANSI_C_ESCAPES = new Map([["\u0007", "\\a"], ["\b", "\\b"], ["\u001b", "\\E"], ["\f", "\\f"], ["\n", "\\n"], ["\r", "\\r"], ["\t", "\\t"], ["\v", "\\v"], ["'", "\\'"], ["\\", "\\\\"]]);

/** How bash writes a value in `set -x` output and in errors: in single quotes, in `$'...'`, or as a pattern or regex in `[[ ]]`. */
function buildBashTraceForms(value: string): string[] {
  const bytes = [...new TextEncoder().encode(value)];
  const decode = (parts: string[]) => new TextDecoder().decode(Uint8Array.from(parts.join(""), (character) => character.charCodeAt(0)));
  // The locale decides which bytes above ASCII are octal: none, those that are control characters in Latin-1, or all.
  const ansiC = [0x7f, 0x9f, 0xff].map((lastOctal) => decode(bytes.map((byte) => {
    const character = String.fromCharCode(byte);
    const isOctal = byte < 0x20 || (byte >= 0x7f && byte <= lastOctal);
    return ANSI_C_ESCAPES.get(character) ?? (isOctal ? `\\${byte.toString(8).padStart(3, "0")}` : character);
  })));
  return [
    ...ansiC,
    value.replaceAll("'", "'\\''"),
    value.replace(/[$()*+\-.?[\\^{|]/g, "\\$&"),
    value.replace(/[^]/gu, "\\$&"),
    decode(bytes.map((byte) => `\\${String.fromCharCode(byte)}`)),
  ];
}

/** The other forms in which a secret can stand in output: in a URL, a shell command, bash trace output or JSON. */
export function buildDerivedSecureValues(value: string): string[] {
  const inJson = JSON.stringify(value).slice(1, -1);
  // A result can hold JSON as text inside other JSON.
  const derived = new Set([inJson, JSON.stringify(inJson).slice(1, -1), ...buildBashTraceForms(value)]);

  for (const encode of [encodeURIComponent, encodeURI]) {
    try {
      const encoded = encode(value);
      if (encoded !== value) {
        derived.add(encoded);
      }
    } catch {
      // Ignore values the URL encoder cannot represent.
    }
  }

  if (value.includes("'")) {
    derived.add(value.replace(/'/g, "'\"'\"'"));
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
