import type { JsonInputObject, JsonObject } from "../../shared/json";
import { MAX_PARAMETER_PATTERN_LENGTH } from "./runbooks.schemas";
import type { z } from "zod";
import type {
  executionStatusSchema,
  executionStepStatusSchema,
  LogFilterConfig,
  runbookActionTypeSchema,
  runbookExecutionCompletionReasonSchema,
  runbookExecutionSourceSchema,
  runbookHttpMethodSchema,
  runbookLlmProviderKeyWithCliSchema,
  runbookTriggerSurfaceSchema,
} from "./runbooks.schemas";
import type { RunbookExportArtifactV1 } from "./export.schemas";

import type { ErrorSourceType } from "../error-sources/desktop-error-sources.types";

export type RunbookActionType = z.infer<typeof runbookActionTypeSchema>;
export type RunbookHttpMethod = z.infer<typeof runbookHttpMethodSchema>;
export type RunbookLlmProviderKey = z.infer<
  typeof runbookLlmProviderKeyWithCliSchema
>;

export type RunbookHttpHeader = {
  key: string;
  value: string;
}

export interface RunbookActionParameter {
  id: string;
  key: string;
  label?: string;
  description?: string;
  defaultValue?: string;
  required?: boolean;
  secure?: boolean;
  raw?: boolean;
  allowedValues?: string[];
  pattern?: string;
}

export type RunbookParameterValues = Record<string, string>;

export interface RunbookActionRecord<TTelemetryActionConfig = unknown> {
  id: string;
  type: RunbookActionType;
  title: string;
  command?: string;
  prompt?: string;
  llmProviderKey?: RunbookLlmProviderKey;
  llmModel?: string;
  url?: string;
  method?: RunbookHttpMethod;
  headers?: RunbookHttpHeader[];
  body?: string;
  connectorId?: string;
  connectorActionId?: string;
  connectorInput?: string;
  connectorAuth?: string;
  query?: string;
  sourceId?: string;
  parameters?: RunbookActionParameter[];
  logFilter?: LogFilterConfig;
  telemetryConfig?: TTelemetryActionConfig;
}

export interface RunbookRecord<TTelemetryActionConfig = unknown> {
  id: string;
  title: string;
  description: string;
  idleTimeout?: number;
  revisionNumber: number;
  actions: RunbookActionRecord<TTelemetryActionConfig>[];
  createdAt: string;
  updatedAt: string;
}

export type DesktopExportedRunbookV1 =
  RunbookExportArtifactV1["runbooks"][number] & {
    idleTimeout?: number;
  };

export type DesktopRunbookExportArtifactV1 = Omit<
  RunbookExportArtifactV1,
  "runbooks"
> & {
  runbooks: DesktopExportedRunbookV1[];
};

export interface RunbookContextV1<TTelemetryActionConfig = unknown> {
  format: "bitsentry.runbook.context";
  version: 1;
  runbook: {
    id: string;
    title: string;
    description: string;
    revisionNumber: number;
    updatedAt: string;
    actionCount: number;
  };
  summary: {
    purposeText: string;
    actionTypeCounts: Record<RunbookActionType, number>;
    orderedActionTitles: string[];
  };
  globalReferences?: Array<{
    key: string;
    secure?: boolean;
    description?: string;
  }>;
  actions: Array<{
    id: string;
    order: number;
    type: RunbookActionType;
    title: string;
    payload: {
      command?: string;
      prompt?: string;
      llmProviderKey?: RunbookLlmProviderKey;
      llmModel?: string;
      url?: string;
      method?: RunbookHttpMethod;
      headers?: RunbookHttpHeader[];
      body?: string;
      connectorId?: string;
      connectorActionId?: string;
      connectorInput?: string;
      connectorAuth?: string;
      query?: string;
      sourceId?: string;
      parameters?: RunbookActionParameter[];
      logFilter?: LogFilterConfig;
      telemetryConfig?: TTelemetryActionConfig;
    };
  }>;
}

export type RunbookExecutionStatus = z.infer<typeof executionStatusSchema>;
export type RunbookExecutionCompletionReason = z.infer<
  typeof runbookExecutionCompletionReasonSchema
>;
export type RunbookExecutionStepStatus = z.infer<
  typeof executionStepStatusSchema
>;
export type RunbookExecutionSource = z.infer<
  typeof runbookExecutionSourceSchema
>;
export type RunbookTriggerSurface = z.infer<typeof runbookTriggerSurfaceSchema>;

export interface RunbookTriggerContext {
  entrypoint: RunbookTriggerSurface;
  needId?: string;
  needLabel?: string;
  sourceId?: string;
  sourceName?: string;
  sourceType?: ErrorSourceType;
  incidentThreadId?: string;
}

export interface RunbookExecutionStepRecord {
  actionId: string;
  order: number;
  type: RunbookActionType;
  title: string;
  status: RunbookExecutionStepStatus;
  input?: JsonInputObject;
  startedAt?: string;
  completedAt?: string;
  output?: string;
  error?: string;
  exitCode?: number;
  statusCode?: number;
  streamDeltas?: Array<{
    timestamp: string;
    text: string;
    kind?: "text" | "command_output";
  }>;
  metadata?: JsonInputObject;
  structuredOutput?: JsonInputObject;
}

export interface RunbookExecutionRecord {
  executionId: string;
  runbookId: string;
  runbookRevisionNumber?: number;
  incidentThreadId?: string;
  runbookTitle: string;
  status: RunbookExecutionStatus;
  snapshotVersion?: number;
  startedAt: string;
  completedAt?: string;
  completionReason?: RunbookExecutionCompletionReason;
  idleTimeoutMinutes?: number;
  lastActivityAt?: string;
  parameterValues?: RunbookParameterValues;
  source: RunbookExecutionSource;
  triggerContext?: RunbookTriggerContext;
  steps: RunbookExecutionStepRecord[];
}

export const DEFAULT_RUNBOOK_IDLE_TIMEOUT_MINUTES = 30;
export const MAX_RUNBOOK_IDLE_TIMEOUT_MINUTES = 1440;
const RUNBOOK_TIME_WINDOW_PARAMETER_KEYS = new Set(["since", "until"]);
const ISO_LIKE_TIMESTAMP_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})?$/;

function parseNumericRunbookIdleTimeout(value: unknown): number {
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "string" && value.trim().length > 0) {
    return Number(value);
  }

  return Number.NaN;
}

export function normalizeRunbookIdleTimeout(
  value: unknown,
): number | undefined {
  if (value == null || value === "") {
    return undefined;
  }

  const parsed = parseNumericRunbookIdleTimeout(value);

  if (
    Number.isInteger(parsed) &&
    parsed >= 0 &&
    parsed <= MAX_RUNBOOK_IDLE_TIMEOUT_MINUTES
  ) {
    return parsed;
  }

  return undefined;
}

export function parseRunbookIdleTimeoutForUpdate(
  value: unknown,
): number | undefined {
  const parsed = normalizeRunbookIdleTimeout(value);
  if (parsed == null && value != null && value !== "") {
    throw new Error(
      `Runbook idle timeout must be an integer from 0 to ${String(MAX_RUNBOOK_IDLE_TIMEOUT_MINUTES)} minutes`,
    );
  }
  return parsed;
}

function padUtcComponent(value: number): string {
  return String(value).padStart(2, "0");
}

function formatUtcRunbookTimestamp(value: Date): string {
  return `${String(value.getUTCFullYear())}-${padUtcComponent(value.getUTCMonth() + 1)}-${padUtcComponent(value.getUTCDate())} ${padUtcComponent(value.getUTCHours())}:${padUtcComponent(value.getUTCMinutes())}:${padUtcComponent(value.getUTCSeconds())} UTC`;
}

function preserveOriginalWhenTrimmedEmpty(
  trimmedValue: string,
  originalValue: string,
): string {
  if (trimmedValue.length > 0) {
    return trimmedValue;
  }

  return originalValue;
}

function normalizeIsoLikeTimestamp(trimmedValue: string): string {
  const match = trimmedValue.match(ISO_LIKE_TIMESTAMP_PATTERN);
  if (match === null) {
    return trimmedValue;
  }

  const datePart = match[1];
  const timePart = match[2];
  const timezonePart = match[3];
  if (datePart === undefined || timePart === undefined) {
    return trimmedValue;
  }

  if (timezonePart === undefined) {
    return `${datePart} ${timePart}`;
  }

  if (timezonePart === "Z") {
    return `${datePart} ${timePart} UTC`;
  }

  const parsed = new Date(trimmedValue);
  if (Number.isNaN(parsed.getTime())) {
    return trimmedValue;
  }

  return formatUtcRunbookTimestamp(parsed);
}

function normalizeTimeWindowParameterValue(key: string, value: string): string {
  if (!RUNBOOK_TIME_WINDOW_PARAMETER_KEYS.has(key.trim().toLowerCase())) {
    return value;
  }

  const trimmedValue = value.trim();
  if (!ISO_LIKE_TIMESTAMP_PATTERN.test(trimmedValue)) {
    return preserveOriginalWhenTrimmedEmpty(trimmedValue, value);
  }

  return normalizeIsoLikeTimestamp(trimmedValue);
}

function normalizedRunbookParameterEntries(
  parameterValues: RunbookParameterValues,
  normalizeValue: (key: string, value: string) => string,
): Array<readonly [string, string]> {
  const entries: Array<readonly [string, string]> = [];
  for (const [key, value] of Object.entries(parameterValues)) {
    const normalizedKey = key.trim();
    if (normalizedKey.length > 0) {
      entries.push([normalizedKey, normalizeValue(normalizedKey, value)]);
    }
  }

  return entries;
}

export function normalizeRunbookParameterValues(
  parameterValues: RunbookParameterValues | undefined,
): RunbookParameterValues {
  if (parameterValues === undefined) {
    return {};
  }

  return Object.fromEntries(
    normalizedRunbookParameterEntries(parameterValues, (_key, value) => value),
  );
}

export function normalizeJournalTimeWindowParameterValues(
  parameterValues: RunbookParameterValues | undefined,
): RunbookParameterValues {
  if (parameterValues === undefined) {
    return {};
  }

  return Object.fromEntries(
    normalizedRunbookParameterEntries(
      parameterValues,
      normalizeTimeWindowParameterValue,
    ),
  );
}

/** Missing required runbook parameter keys, split by whether any are secure. */
export interface MissingRequiredRunbookParameters {
  keys: string[];
  secureKeys: string[];
}

function runbookParameterHasDefaultValue(
  parameter: Pick<RunbookActionParameter, "defaultValue">,
): boolean {
  return (
    parameter.defaultValue !== undefined &&
    parameter.defaultValue.trim().length > 0
  );
}

/** Collects required runbook parameters that lack both a default value and a supplied non-empty value. */
export function findMissingRequiredRunbookParameters(
  runbook: Pick<RunbookRecord, "actions">,
  parameterValues: RunbookParameterValues | undefined,
): MissingRequiredRunbookParameters {
  const merged = new Map<
    string,
    { required: boolean; hasDefault: boolean; secure: boolean }
  >();
  for (const action of runbook.actions) {
    for (const parameter of action.parameters ?? []) {
      const existing = merged.get(parameter.key);
      merged.set(parameter.key, {
        required: existing?.required === true || parameter.required !== false,
        hasDefault:
          existing?.hasDefault === true ||
          runbookParameterHasDefaultValue(parameter),
        secure: existing?.secure === true || parameter.secure === true,
      });
    }
  }
  const keys: string[] = [];
  const secureKeys: string[] = [];
  for (const [key, meta] of merged.entries()) {
    if (!meta.required || meta.hasDefault) continue;
    const supplied = parameterValues?.[key];
    if (typeof supplied === "string" && supplied.trim().length > 0) continue;
    keys.push(key);
    if (meta.secure) secureKeys.push(key);
  }
  return { keys, secureKeys };
}

/** Validation violation for a supplied runbook parameter value. */
export interface RunbookParameterValidationIssue {
  key: string;
  reason: string;
}

const TEMPLATE_PARAM_KEY_PATTERN = /\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}|\$\{\s*params\.([A-Za-z_][\w.-]*)\s*\}/g;

function extractActionTemplateStrings(action: RunbookActionRecord): string[] {
  const values: string[] = [];
  for (const field of [action.command, action.prompt, action.url, action.body, action.query]) {
    if (typeof field === "string" && field.length > 0) {
      values.push(field);
    }
  }
  for (const header of action.headers ?? []) {
    if (header.value.length > 0) values.push(header.value);
  }
  return values;
}

/** Collects all parameter keys declared on actions or referenced in action templates. */
export function collectKnownRunbookParameterKeys(
  runbook: Pick<RunbookRecord, "actions">,
): Set<string> {
  const keys = new Set<string>();
  for (const action of runbook.actions) {
    for (const parameter of action.parameters ?? []) {
      keys.add(parameter.key);
    }
    for (const text of extractActionTemplateStrings(action)) {
      for (const match of text.matchAll(TEMPLATE_PARAM_KEY_PATTERN)) {
        const key = match[1] ?? match[2];
        if (key !== undefined) keys.add(key);
      }
    }
  }
  return keys;
}

function collectDeclaredParametersByKey(
  runbook: Pick<RunbookRecord, "actions">,
): Map<string, RunbookActionParameter[]> {
  const declaredByKey = new Map<string, RunbookActionParameter[]>();
  for (const action of runbook.actions) {
    for (const parameter of action.parameters ?? []) {
      const existing = declaredByKey.get(parameter.key) ?? [];
      existing.push(parameter);
      declaredByKey.set(parameter.key, existing);
    }
  }
  return declaredByKey;
}

export function isUsableParameterPattern(pattern: string): boolean {
  if (pattern.length > MAX_PARAMETER_PATTERN_LENGTH) return false;
  try {
    return new RegExp(pattern) instanceof RegExp;
  } catch {
    return false;
  }
}

/**
 * Null when the pattern backtracks for too long: only `vm` can stop a regular expression that is running. The window
 * bundle holds this file too but never runs this, so `vm` is not imported.
 */
function matchesPattern(pattern: string, value: string): boolean | null {
  const { Script } = process.getBuiltinModule("node:vm");
  const test = new Script("new RegExp(source).test(value)");
  try {
    return test.runInNewContext({ source: `^(?:${pattern})$`, value }, { timeout: 100 }) === true;
  } catch {
    return null;
  }
}

function validateParameterAgainstDefinition(
  key: string,
  value: string,
  definition: RunbookActionParameter,
): RunbookParameterValidationIssue | null {
  if (definition.required !== true && value === "") {
    return null;
  }

  if (
    Array.isArray(definition.allowedValues) &&
    definition.allowedValues.length > 0 &&
    !definition.allowedValues.includes(value)
  ) {
    return {
      key,
      reason: `must be one of: ${definition.allowedValues.join(", ")}`,
    };
  }

  if (definition.pattern === undefined || definition.pattern.length === 0) {
    return null;
  }

  if (!isUsableParameterPattern(definition.pattern)) {
    return { key, reason: "has an invalid parameter validation pattern" };
  }
  const matches = matchesPattern(definition.pattern, value);
  if (matches === null) {
    return { key, reason: "takes too long to check against its pattern" };
  }
  if (!matches) {
    return {
      key,
      reason: `does not match required pattern ${definition.pattern}`,
    };
  }
  return null;
}

function validateParameterAgainstDefinitions(
  key: string,
  value: string,
  definitions: RunbookActionParameter[],
): RunbookParameterValidationIssue | null {
  for (const definition of definitions) {
    const issue = validateParameterAgainstDefinition(key, value, definition);
    if (issue !== null) return issue;
  }
  return null;
}

/** Validates supplied parameter values against declared runbook parameter schemas, enums, and safety constraints. */
export function validateRunbookParameterValues(
  runbook: Pick<RunbookRecord, "actions">,
  parameterValues: RunbookParameterValues | undefined,
  options: { rejectUnknownKeys?: boolean } = {},
): RunbookParameterValidationIssue[] {
  if (parameterValues === undefined) {
    return [];
  }

  const declaredByKey = collectDeclaredParametersByKey(runbook);
  const knownKeys = collectKnownRunbookParameterKeys(runbook);
  const issues: RunbookParameterValidationIssue[] = [];

  for (const [key, value] of Object.entries(parameterValues)) {
    if (value.includes("\0")) {
      issues.push({ key, reason: "must not contain null bytes" });
      continue;
    }

    const definitions = declaredByKey.get(key);
    if (definitions === undefined) {
      if (options.rejectUnknownKeys === true && knownKeys.size > 0 && !knownKeys.has(key)) {
        issues.push({ key, reason: "is not a declared parameter on this runbook" });
      }
      continue;
    }

    const issue = validateParameterAgainstDefinitions(key, value, definitions);
    if (issue !== null) {
      issues.push(issue);
    }
  }

  return issues;
}

const RUNBOOK_EXECUTION_SOURCE_VALUES = [
  "manual",
  "agent",
] as const satisfies readonly RunbookExecutionSource[];
const RUNBOOK_EXECUTION_SOURCES = new Set<string>(
  RUNBOOK_EXECUTION_SOURCE_VALUES,
);
const RUNBOOK_TRIGGER_SURFACE_VALUES = [
  "runbooks",
  "incident_detail",
  "incident_workspace",
  "diagnosis",
] as const satisfies readonly RunbookTriggerSurface[];
const RUNBOOK_TRIGGER_SURFACES = new Set<string>(
  RUNBOOK_TRIGGER_SURFACE_VALUES,
);
const RUNBOOK_TRIGGER_CONTEXT_STRING_FIELDS = [
  "needId",
  "needLabel",
  "sourceId",
  "sourceName",
  "incidentThreadId",
] as const satisfies readonly (keyof RunbookTriggerContext)[];
function isRunbookExecutionSource(
  value: string,
): value is RunbookExecutionSource {
  return RUNBOOK_EXECUTION_SOURCES.has(value);
}

function isRunbookTriggerSurface(
  value: string,
): value is RunbookTriggerSurface {
  return RUNBOOK_TRIGGER_SURFACES.has(value);
}

function asRunbookObject(value: unknown): JsonObject | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as JsonObject;
  }

  return undefined;
}

function parseRunbookTriggerSurface(
  value: unknown,
): RunbookTriggerSurface | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  if (isRunbookTriggerSurface(value)) {
    return value;
  }

  return undefined;
}

function addRunbookTriggerStringFields(
  context: RunbookTriggerContext,
  input: JsonObject,
): void {
  for (const key of RUNBOOK_TRIGGER_CONTEXT_STRING_FIELDS) {
    const value = input[key];
    if (typeof value === "string") {
      context[key] = value;
    }
  }
}

function parseRunbookTriggerSourceType(
  value: unknown,
): RunbookTriggerContext["sourceType"] | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return undefined;
  }

  return normalized;
}

export function parseRunbookExecutionSource(
  value: unknown,
): RunbookExecutionSource | null {
  if (typeof value !== "string") {
    return null;
  }

  if (isRunbookExecutionSource(value)) {
    return value;
  }

  return null;
}

export function normalizeRunbookTriggerContext(
  value: unknown,
): RunbookTriggerContext | undefined {
  const input = asRunbookObject(value);
  if (input === undefined) {
    return undefined;
  }

  const entrypoint = parseRunbookTriggerSurface(input.entrypoint);
  if (entrypoint === undefined) {
    return undefined;
  }

  const context: RunbookTriggerContext = { entrypoint };
  addRunbookTriggerStringFields(context, input);
  const sourceType = parseRunbookTriggerSourceType(input.sourceType);
  if (sourceType !== undefined) {
    context.sourceType = sourceType;
  }

  return context;
}

const RUNBOOK_ACTION_TYPE_VALUES = [
  "shell",
  "llm",
  "http",
  "connector",
  "external_source",
  "telemetry_existing_entry",
  "data_source_query",
  "telemetry_ingest",
  "diagnosis",
] as const satisfies readonly RunbookActionType[];
const RUNBOOK_ACTION_TYPES = new Set<string>(RUNBOOK_ACTION_TYPE_VALUES);

function isRunbookActionType(value: string): value is RunbookActionType {
  return RUNBOOK_ACTION_TYPES.has(value);
}

function parseRunbookActionType(
  value: string,
): RunbookActionType | undefined {
  if (isRunbookActionType(value)) {
    return value;
  }

  return undefined;
}

export function normalizeRunbookActionType(
  value: unknown,
  fallback: RunbookActionType = "shell",
): RunbookActionType {
  if (typeof value !== "string") {
    return fallback;
  }

  const raw = value.trim().toLowerCase();
  const parsed = parseRunbookActionType(raw);
  if (parsed !== undefined) {
    return parsed;
  }

  return fallback;
}
