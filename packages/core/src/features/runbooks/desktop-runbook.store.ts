import { randomUUID } from "crypto";
import type { DbClient, DbRow } from "../desktop/desktop-database-client";
import { isJsonInputObject, isJsonObject, type JsonInputObject } from "../../shared/json";
import {
  SqliteErrorSourcesRepositoryAdapter,
  type ErrorSourceDatabase,
} from "../error-sources/desktop-sqlite-error-sources.adapter";
import {
  normalizeRunbookIdleTimeout,
  normalizeRunbookActionType,
  parseRunbookIdleTimeoutForUpdate,
  type DesktopRunbookExportArtifactV1,
  type RunbookActionRecord,
  type RunbookActionParameter,
  type RunbookActionType,
  type RunbookContextV1,
  type RunbookHttpHeader,
  type RunbookHttpMethod,
  type RunbookLlmProviderKey,
  type RunbookRecord,
} from "./desktop-runbook.types";
import {
  collectRunbookGlobalReferences,
  createImportedRunbookTitle,
  normalizeRunbookImportOptions,
} from "./import-export";
import {
  type ImportRunbooksInput,
  type RunbookImportSummary,
} from "./export.schemas";
import {
  logFilterConfigSchema,
  runbookHttpMethodSchema,
  runbookLlmProviderKeySchema,
  runbookTriggerSurfaceSchema,
  telemetryQueryModeSchema,
  type TelemetryActionConfigWithCli as TelemetryActionConfig,
  type LogFilterConfig,
} from "./runbooks.schemas";
import { errorSourceTypeSchema } from "../error-sources/error-sources.schemas";
import type { ErrorSourceCredentialsStore } from "../error-sources/resolve-error-source-credentials";
import type {
  GlobalVariable,
  GlobalVariableInput,
} from "./globals.schemas";

type DesktopRunbookActionRecord = RunbookActionRecord<TelemetryActionConfig>;
type DesktopRunbookRecord = RunbookRecord<TelemetryActionConfig>;
type DesktopRunbookContext = RunbookContextV1<TelemetryActionConfig>;
type DesktopRunbookActionsUpdate = {
  runbookId: string;
  actions: RunbookActionRecord[];
};
type DesktopExternalSourceExport = NonNullable<
  DesktopRunbookExportArtifactV1["externalSources"]
>[number];
type DesktopErrorSource = Awaited<
  ReturnType<SqliteErrorSourcesRepositoryAdapter["findMany"]>
>[number];
type DesktopExportedRunbook = DesktopRunbookExportArtifactV1["runbooks"][number];
type ImportedExternalSourcesState = {
  sourceIdByRef: Map<string, string>;
  sourceFingerprintByRef: Map<string, string>;
  warnings: string[];
};
type RunbookImportLoopContext = {
  summary: RunbookImportSummary;
  conflictPolicy: "skip" | "duplicate";
  dryRun: boolean;
  existingTitles: Set<string>;
  existingRunbookByFingerprint: Map<string, DesktopRunbookRecord>;
  importedExternalSources: ImportedExternalSourcesState;
  resolvedSourceFingerprintsById: Map<string, string>;
};

export interface DesktopRunbookStoreDatabase extends ErrorSourceDatabase {
  runbook: DbClient['runbook'];
  runbookAction: DbClient['runbookAction'];
  $executeRawUnsafe(query: string): Promise<null>;
}

export interface DesktopRunbookStoreGlobalVariablesService {
  list(): Promise<GlobalVariable[]>;
  create(input: GlobalVariableInput): Promise<GlobalVariable>;
}

function asObject(value: unknown): JsonInputObject {
  if (isJsonInputObject(value)) {
    return value;
  }

  return {};
}

function asString(value: unknown, fallback = ""): string {
  if (typeof value === "string") {
    return value;
  }

  return fallback;
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  return value;
}

function serializeOptionalJson(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }

  return JSON.stringify(value);
}

function warningsForResult(warnings: Set<string>): string[] | undefined {
  if (warnings.size === 0) {
    return undefined;
  }

  return [...warnings];
}

function normalizeImportedFingerprintLlmProviderKey(
  providerKey: RunbookLlmProviderKey | undefined,
): RunbookLlmProviderKey | undefined {
  if (providerKey === "claude_code" || providerKey === "codex") {
    return undefined;
  }

  return providerKey;
}

function sourceIdFromArtifactRef(
  sourceRef: string | undefined,
  sourceIdByRef: Map<string, string>,
): string | undefined {
  if (sourceRef === undefined || sourceRef.length === 0) {
    return undefined;
  }

  return sourceIdByRef.get(sourceRef);
}

function sanitizeExportedErrorSourceConfiguration(
  value: unknown,
) {
  const configuration = isJsonObject(value) ? value : {};
  const sanitized = { ...configuration };
  delete sanitized.oauthClientSecret;
  return sanitized;
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }

  if (value !== null && typeof value === "object") {
    const entries = Object.entries(asObject(value))
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(
        ([key, entryValue]) =>
          `${JSON.stringify(key)}:${stableSerialize(entryValue)}`,
      );
    return `{${entries.join(",")}}`;
  }

  return JSON.stringify(value);
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return [
    ...new Set(
      value
        .map((item) => asString(item).trim())
        .filter((item) => item.length > 0),
    ),
  ].sort((left, right) => left.localeCompare(right));
}

function toArtifactRefSlug(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = slug.length;
  while (slug[start] === "-") start += 1;
  while (end > start && slug[end - 1] === "-") end -= 1;
  return slug.slice(start, end);
}

function buildArtifactSourceRefs(
  sourcesById: Map<
    string,
    Awaited<ReturnType<SqliteErrorSourcesRepositoryAdapter["findById"]>>
  >,
): Map<string, string> {
  const usedRefs = new Set<string>();
  const refsById = new Map<string, string>();
  let unnamedIndex = 1;

  for (const source of sourcesById.values()) {
    if (source === null) {
      continue;
    }

    let baseRef = toArtifactRefSlug(source.name);
    if (baseRef.length === 0) {
      baseRef = `external-source-${String(unnamedIndex)}`;
    }
    let nextRef = baseRef;
    let suffix = 2;
    while (usedRefs.has(nextRef)) {
      nextRef = `${baseRef}-${String(suffix)}`;
      suffix += 1;
    }

    usedRefs.add(nextRef);
    refsById.set(source.id, nextRef);
    unnamedIndex += 1;
  }

  return refsById;
}

function buildExternalSourceFingerprint(
  sourceType: string,
  configuration: unknown,
  pluginId?: string,
): string {
  const config = sanitizeExportedErrorSourceConfiguration(configuration);
  return `${sourceType}:${pluginId ?? ""}::${stableSerialize(config)}`;
}

function readExternalSourcePluginId(
  additionalMetadata: JsonInputObject | null | undefined,
): string | undefined {
  const pluginId = asString(additionalMetadata?.pluginId).trim();
  if (pluginId.length === 0) {
    return undefined;
  }

  return pluginId;
}

function buildExternalSourceAdditionalMetadata(
  pluginId: string | undefined,
) {
  if (pluginId === undefined || pluginId.length === 0) {
    return null;
  }

  return { pluginId };
}

function normalizeExportedExternalSourceCredentials(value: unknown) {
  const credentials = asObject(value);
  const authToken = asString(credentials.authToken).trim();
  const refreshToken = asString(credentials.refreshToken).trim();
  const grantedScopes = normalizeStringArray(credentials.grantedScopes);

  const exportedCredentials: DesktopExternalSourceExport["credentials"] = {};

  if (authToken.length > 0) {
    exportedCredentials.authToken = authToken;
  }

  if (refreshToken.length > 0) {
    exportedCredentials.refreshToken = refreshToken;
  }

  if (typeof credentials.expiresAt === "string") {
    const expiresAt = credentials.expiresAt.trim();
    if (expiresAt.length > 0) {
      exportedCredentials.expiresAt = expiresAt;
    }
  }

  if (grantedScopes.length > 0) {
    exportedCredentials.grantedScopes = grantedScopes;
  }

  return exportedCredentials;
}

function collectReferencedArtifactSourceRefs(
  runbooks: DesktopRunbookExportArtifactV1["runbooks"],
): string[] {
  return [
    ...new Set(
      runbooks.flatMap((runbook) =>
        runbook.actions.flatMap((action) => {
          if (action.type !== "external_source") {
            return [];
          }

          const sourceRef = action.sourceRef?.trim();
          if (sourceRef === undefined || sourceRef.length === 0) {
            return [];
          }

          return [sourceRef];
        }),
      ),
    ),
  ];
}

function normalizeRunbookParameterFingerprint(
  value: unknown,
): Array<JsonInputObject> | undefined {
  const parameters = normalizeRunbookParameters(value);
  if (parameters === undefined || parameters.length === 0) {
    return undefined;
  }

  return parameters.map((parameter) => {
    const normalizedParameter: JsonInputObject = {
      key: parameter.key,
    };

    if (typeof parameter.defaultValue === "string") {
      normalizedParameter.defaultValue = parameter.defaultValue;
    }

    if (typeof parameter.required === "boolean") {
      normalizedParameter.required = parameter.required;
    }

    if (parameter.secure === true) {
      normalizedParameter.secure = true;
    }

    return normalizedParameter;
  });
}

type RunbookActionFingerprintInput = {
  type: RunbookActionType;
  command?: string;
  prompt?: string;
  llmProviderKey?: RunbookLlmProviderKey;
  llmModel?: string;
  url?: string;
  method?: RunbookHttpMethod;
  headers?: RunbookHttpHeader[];
  body?: string;
  pluginId?: string;
  pluginActionId?: string;
  pluginInput?: string;
  pluginAuth?: string;
  query?: string;
  sourceId?: string;
  sourceRef?: string;
  parameters?: RunbookActionParameter[];
  logFilter?: LogFilterConfig;
  telemetryConfig?: TelemetryActionConfig;
  title?: string;
};

function buildSharedRunbookActionFingerprint(action: RunbookActionFingerprintInput) {
  const shared: JsonInputObject = { type: action.type };
  if (action.logFilter !== undefined) shared.logFilter = action.logFilter;
  if (action.parameters !== undefined && action.parameters.length > 0) shared.parameters = normalizeRunbookParameterFingerprint(action.parameters);
  return shared;
}

function buildLlmActionFingerprint(action: RunbookActionFingerprintInput, shared: JsonInputObject) {
  const fingerprint: JsonInputObject = { ...shared, prompt: action.prompt ?? "" };
  if (action.llmProviderKey !== undefined) fingerprint.llmProviderKey = action.llmProviderKey;
  if (action.llmModel !== undefined && action.llmModel.length > 0) fingerprint.llmModel = action.llmModel;
  return fingerprint;
}

function buildHttpActionFingerprint(action: RunbookActionFingerprintInput, shared: JsonInputObject) {
  const fingerprint: JsonInputObject = { ...shared, method: action.method ?? "GET", url: action.url ?? "" };
  if (typeof action.body === "string") fingerprint.body = action.body;
  if (action.headers !== undefined && action.headers.length > 0) fingerprint.headers = action.headers;
  return fingerprint;
}

function buildExternalSourceActionFingerprint(
  action: RunbookActionFingerprintInput,
  shared: JsonInputObject,
  resolveSourceFingerprint: (sourceId: string) => string | undefined,
) {
  const sourceId = action.sourceId?.trim();
  const sourceRef = action.sourceRef?.trim();
  if (sourceId === undefined || sourceId.length === 0) {
    if (sourceRef === undefined || sourceRef.length === 0) throw new Error(`External Source action "${action.title ?? "Untitled action"}" is missing a selected source`);
    return { ...shared, query: action.query ?? "", sourceFingerprint: `unresolved:${sourceRef}` };
  }
  const sourceFingerprint = resolveSourceFingerprint(sourceId);
  if (sourceFingerprint === undefined || sourceFingerprint.length === 0) throw new Error(`External Source action "${action.title ?? "Untitled action"}" could not resolve a matching data source`);
  return { ...shared, query: action.query ?? "", sourceFingerprint };
}

function buildTelemetryActionFingerprint(action: RunbookActionFingerprintInput, shared: JsonInputObject) {
  const fingerprint: JsonInputObject = { ...shared };
  if (typeof action.body === "string") fingerprint.body = action.body;
  if (typeof action.query === "string") fingerprint.query = action.query;
  if (action.telemetryConfig !== undefined) fingerprint.telemetryConfig = action.telemetryConfig;
  return fingerprint;
}

function normalizeRunbookActionFingerprint(
  action: RunbookActionFingerprintInput,
  resolveSourceFingerprint: (sourceId: string) => string | undefined,
) {
  const shared = buildSharedRunbookActionFingerprint(action);

  switch (action.type) {
    case "shell": {
      return {
        ...shared,
        command: action.command ?? "",
      };
    }
    case "llm": {
      return buildLlmActionFingerprint(action, shared);
    }
    case "http": {
      return buildHttpActionFingerprint(action, shared);
    }
    case "plugin": {
      return {
        ...shared,
        pluginId: action.pluginId ?? "",
        pluginActionId: action.pluginActionId ?? "",
        pluginAuth: action.pluginAuth ?? "",
        pluginInput: action.pluginInput ?? "",
      };
    }
    case "external_source": {
      return buildExternalSourceActionFingerprint(action, shared, resolveSourceFingerprint);
    }
    case "telemetry_existing_entry":
    case "data_source_query":
    case "telemetry_ingest":
    case "diagnosis": {
      return buildTelemetryActionFingerprint(action, shared);
    }
    default:
      throw new Error(
        `Unsupported runbook action type: ${String(action.type)}`,
      );
  }
}

function buildRunbookFingerprint(
  actions: Array<{
    type: RunbookActionType;
    command?: string;
    prompt?: string;
    llmProviderKey?: RunbookLlmProviderKey;
    llmModel?: string;
    url?: string;
    method?: RunbookHttpMethod;
    headers?: RunbookHttpHeader[];
    body?: string;
    query?: string;
    sourceId?: string;
    parameters?: RunbookActionParameter[];
    logFilter?: LogFilterConfig;
    telemetryConfig?: TelemetryActionConfig;
    title?: string;
  }>,
  resolveSourceFingerprint: (sourceId: string) => string | undefined,
): string {
  return stableSerialize(
    actions.map((action) =>
      normalizeRunbookActionFingerprint(action, resolveSourceFingerprint),
    ),
  );
}

function asIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

function normalizeRunbookHeaders(
  value: unknown,
): RunbookHttpHeader[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const headers = value
    .map((item) => {
      const header = asObject(item);
      const key = asString(header.key).trim();
      if (key.length === 0) return null;

      return {
        key,
        value: asString(header.value),
      };
    })
    .filter((item): item is RunbookHttpHeader => item !== null);

  if (headers.length === 0) {
    return undefined;
  }

  return headers;
}

function parseRunbookHeaders(value: unknown): RunbookHttpHeader[] | undefined {
  if (Array.isArray(value)) {
    return normalizeRunbookHeaders(value);
  }

  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }

  try {
    return normalizeRunbookHeaders(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function normalizeRunbookParameters(
  value: unknown,
): RunbookActionParameter[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const parameters = value.flatMap((item): RunbookActionParameter[] => {
    const parameter = asObject(item);
    const key = asString(parameter.key).trim();
    if (key.length === 0) return [];

    let label = asString(parameter.label, key).trim();
    if (label.length === 0) {
      label = key;
    }
    const secure = parameter.secure === true;
    const normalizedParameter: RunbookActionParameter = {
      id: asString(parameter.id, key),
      key,
      label,
    };

    if (typeof parameter.description === "string") {
      normalizedParameter.description = parameter.description;
    }

    if (typeof parameter.defaultValue === "string" && !secure) {
      normalizedParameter.defaultValue = parameter.defaultValue;
    }

    if (typeof parameter.required === "boolean") {
      normalizedParameter.required = parameter.required;
    }

    if (secure) {
      normalizedParameter.secure = true;
    }

    if (parameter.raw === true) {
      normalizedParameter.raw = true;
    }

    if (Array.isArray(parameter.allowedValues)) {
      const allowedValues = parameter.allowedValues.filter(
        (entry): entry is string => typeof entry === "string",
      );
      if (allowedValues.length > 0) {
        normalizedParameter.allowedValues = allowedValues;
      }
    }

    if (typeof parameter.pattern === "string" && parameter.pattern.length > 0) {
      normalizedParameter.pattern = parameter.pattern;
    }

    return [normalizedParameter];
  });

  if (parameters.length === 0) {
    return undefined;
  }

  return parameters;
}

function parseRunbookParameters(
  value: unknown,
): RunbookActionParameter[] | undefined {
  if (Array.isArray(value)) {
    return normalizeRunbookParameters(value);
  }

  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }

  try {
    return normalizeRunbookParameters(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function normalizeRunbookLogFilter(
  value: unknown,
): LogFilterConfig | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const parsed = logFilterConfigSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }

  return parsed.data;
}

function parseRunbookLogFilter(value: unknown): LogFilterConfig | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return normalizeRunbookLogFilter(value);
  }

  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }

  try {
    return normalizeRunbookLogFilter(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function parseRunbookLlmProviderKey(value: unknown): RunbookLlmProviderKey | undefined {
  const parsed = runbookLlmProviderKeySchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }

  return parsed.data;
}

function parseRunbookHttpMethod(value: unknown): RunbookHttpMethod | undefined {
  const parsed = runbookHttpMethodSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }

  return parsed.data;
}

function isTelemetryActionType(type: RunbookActionType): boolean {
  return (
    type === "telemetry_existing_entry" ||
    type === "data_source_query" ||
    type === "telemetry_ingest" ||
    type === "diagnosis"
  );
}

const TELEMETRY_LLM_PROVIDER_KEYS = new Set<
  NonNullable<TelemetryActionConfig["llmProviderKey"]>
>(["groq", "kilocode", "openai", "anthropic", "gemini", "openrouter"]);

function isTelemetryLlmProviderKey(
  value: unknown,
): value is NonNullable<TelemetryActionConfig["llmProviderKey"]> {
  return (
    typeof value === "string" &&
    TELEMETRY_LLM_PROVIDER_KEYS.has(
      value as NonNullable<TelemetryActionConfig["llmProviderKey"]>,
    )
  );
}

function normalizePositiveIntegerArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const normalized = value.flatMap((item) => {
    if (!Number.isInteger(item)) {
      return [];
    }

    const numericItem = Number(item);
    if (numericItem <= 0) {
      return [];
    }

    return [numericItem];
  });

  if (normalized.length === 0) {
    return undefined;
  }

  return normalized;
}

function copyTelemetryStringFields(
  config: JsonInputObject,
  normalized: TelemetryActionConfig,
): void {
  if (typeof config.needId === "string") normalized.needId = config.needId;
  if (typeof config.needLabel === "string") normalized.needLabel = config.needLabel;
  if (typeof config.sourceId === "string") normalized.sourceId = config.sourceId;
  if (typeof config.sourceName === "string") normalized.sourceName = config.sourceName;
  if (typeof config.queryText === "string") normalized.queryText = config.queryText;
  if (typeof config.collectionDate === "string") normalized.collectionDate = config.collectionDate;
  if (typeof config.include === "string") normalized.include = config.include;
  if (typeof config.exclude === "string") normalized.exclude = config.exclude;
  if (typeof config.indexPattern === "string") normalized.indexPattern = config.indexPattern;
  if (typeof config.llmModel === "string") normalized.llmModel = config.llmModel;
}

function copyTelemetryValidatedFields(
  config: JsonInputObject,
  normalized: TelemetryActionConfig,
): void {
  if (config.stage === "diagnose" || config.stage === "verify" || config.stage === "recommend") normalized.stage = config.stage;
  const sourceType = errorSourceTypeSchema.safeParse(config.sourceType);
  if (sourceType.success) normalized.sourceType = sourceType.data;
  const queryMode = telemetryQueryModeSchema.safeParse(config.queryMode);
  if (queryMode.success) normalized.queryMode = queryMode.data;
  if (Number.isInteger(config.queryLimit)) normalized.queryLimit = Number(config.queryLimit);
  const telemetryEntryIds = normalizePositiveIntegerArray(config.telemetryEntryIds);
  if (telemetryEntryIds !== undefined) normalized.telemetryEntryIds = telemetryEntryIds;
  const diagnosisEntryIds = normalizePositiveIntegerArray(config.diagnosisEntryIds);
  if (diagnosisEntryIds !== undefined) normalized.diagnosisEntryIds = diagnosisEntryIds;
  if (isTelemetryLlmProviderKey(config.llmProviderKey)) normalized.llmProviderKey = config.llmProviderKey;
  const entrypoint = runbookTriggerSurfaceSchema.safeParse(config.entrypoint);
  if (entrypoint.success) normalized.entrypoint = entrypoint.data;
}

function normalizeTelemetryConfig(
  value: unknown,
): TelemetryActionConfig | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const config = asObject(value);
  const normalized: TelemetryActionConfig = {};
  copyTelemetryStringFields(config, normalized);
  copyTelemetryValidatedFields(config, normalized);

  return normalized;
}

function parseTelemetryConfig(
  type: RunbookActionType,
  value: unknown,
): TelemetryActionConfig | undefined {
  if (!isTelemetryActionType(type)) {
    return undefined;
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return normalizeTelemetryConfig(value);
  }

  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }

  try {
    return normalizeTelemetryConfig(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function serializeRunbookActionBody(
  action: DesktopRunbookActionRecord,
): string | null {
  if (action.type === "plugin") {
    return action.pluginInput ?? null;
  }

  if (isTelemetryActionType(action.type)) {
    if (action.telemetryConfig !== undefined) {
      return JSON.stringify(action.telemetryConfig);
    }

    return action.body ?? null;
  }

  return action.body ?? null;
}

function serializeStoredRunbookActionUrl(
  action: DesktopRunbookActionRecord,
): string | null {
  if (action.type === "plugin") {
    return action.pluginAuth ?? null;
  }

  return action.url ?? null;
}

function serializeStoredRunbookActionQuery(
  action: DesktopRunbookActionRecord,
): string | null {
  if (action.type === "plugin") {
    return action.pluginActionId ?? null;
  }

  return action.query ?? null;
}

function serializeStoredRunbookActionSourceId(
  action: DesktopRunbookActionRecord,
): string | null {
  if (action.type === "plugin") {
    return action.pluginId ?? null;
  }

  return action.sourceId ?? null;
}

function createEmptyActionTypeCounts(): DesktopRunbookContext["summary"]["actionTypeCounts"] {
  return {
    shell: 0,
    llm: 0,
    http: 0,
    plugin: 0,
    external_source: 0,
    telemetry_existing_entry: 0,
    data_source_query: 0,
    telemetry_ingest: 0,
    diagnosis: 0,
  };
}

function copySharedRunbookActionFields(
  target: DesktopRunbookActionRecord,
  action: DesktopRunbookActionRecord,
): void {
  if (action.parameters !== undefined && action.parameters.length > 0) {
    target.parameters = action.parameters;
  }

  if (action.logFilter !== undefined) {
    target.logFilter = action.logFilter;
  }
}

function sanitizeShellRunbookAction(
  target: DesktopRunbookActionRecord,
  action: DesktopRunbookActionRecord,
): DesktopRunbookActionRecord {
  if (typeof action.command === "string") {
    target.command = action.command;
  }
  return target;
}

function sanitizeLlmRunbookAction(
  target: DesktopRunbookActionRecord,
  action: DesktopRunbookActionRecord,
): DesktopRunbookActionRecord {
  if (typeof action.prompt === "string") {
    target.prompt = action.prompt;
  }
  if (typeof action.llmProviderKey === "string") {
    target.llmProviderKey = action.llmProviderKey;
  }
  if (typeof action.llmModel === "string") {
    target.llmModel = action.llmModel;
  }
  return target;
}

function sanitizeHttpRunbookAction(
  target: DesktopRunbookActionRecord,
  action: DesktopRunbookActionRecord,
): DesktopRunbookActionRecord {
  if (typeof action.url === "string") {
    target.url = action.url;
  }
  if (action.method !== undefined) {
    target.method = action.method;
  }
  if (action.headers !== undefined && action.headers.length > 0) {
    target.headers = action.headers;
  }
  if (typeof action.body === "string") {
    target.body = action.body;
  }
  return target;
}

function sanitizePluginRunbookAction(
  target: DesktopRunbookActionRecord,
  action: DesktopRunbookActionRecord,
): DesktopRunbookActionRecord {
  if (typeof action.pluginId === "string") {
    target.pluginId = action.pluginId;
  }
  if (typeof action.pluginActionId === "string") {
    target.pluginActionId = action.pluginActionId;
  }
  if (typeof action.pluginInput === "string") {
    target.pluginInput = action.pluginInput;
  }
  if (
    typeof action.pluginAuth === "string" &&
    action.pluginAuth.trim().length > 0
  ) {
    target.pluginAuth = action.pluginAuth;
  }
  return target;
}

function sanitizeExternalSourceRunbookAction(
  target: DesktopRunbookActionRecord,
  action: DesktopRunbookActionRecord,
): DesktopRunbookActionRecord {
  if (typeof action.query === "string") {
    target.query = action.query;
  }
  if (typeof action.sourceId === "string") {
    target.sourceId = action.sourceId;
  }
  return target;
}

function sanitizeTelemetryRunbookAction(
  target: DesktopRunbookActionRecord,
  action: DesktopRunbookActionRecord,
): DesktopRunbookActionRecord {
  if (typeof action.body === "string") {
    target.body = action.body;
  }
  if (typeof action.query === "string") {
    target.query = action.query;
  }
  if (typeof action.sourceId === "string") {
    target.sourceId = action.sourceId;
  }
  if (action.telemetryConfig !== undefined) {
    target.telemetryConfig = action.telemetryConfig;
  }
  return target;
}

function sanitizeRunbookAction(
  action: DesktopRunbookActionRecord,
): DesktopRunbookActionRecord {
  const sanitized: DesktopRunbookActionRecord = {
    id: action.id,
    type: action.type,
    title: action.title,
  };
  copySharedRunbookActionFields(sanitized, action);

  switch (action.type) {
    case "shell":
      return sanitizeShellRunbookAction(sanitized, action);
    case "llm":
      return sanitizeLlmRunbookAction(sanitized, action);
    case "http":
      return sanitizeHttpRunbookAction(sanitized, action);
    case "plugin":
      return sanitizePluginRunbookAction(sanitized, action);
    case "external_source":
      return sanitizeExternalSourceRunbookAction(sanitized, action);
    case "telemetry_existing_entry":
    case "data_source_query":
    case "telemetry_ingest":
    case "diagnosis":
      return sanitizeTelemetryRunbookAction(sanitized, action);
    default:
      throw new Error(
        `Unsupported runbook action type: ${String(action.type)}`,
      );
  }
}

function assertValidAction(action: DesktopRunbookActionRecord): void {
  if (action.type === "diagnosis" && action.telemetryConfig?.stage === undefined) {
    throw new Error("Diagnosis actions require a stage");
  }
  if (action.title.trim().length === 0) {
    throw new Error("Runbook action title is required");
  }

  if (action.type === "external_source") {
    if (action.query === undefined || action.query.trim().length === 0) {
      throw new Error("External Source action is missing a query");
    }
    if (action.sourceId === undefined || action.sourceId.trim().length === 0) {
      throw new Error("External Source action is missing a source selection");
    }
  }

  else if (action.type === "plugin") {
    if (action.pluginId === undefined || action.pluginId.trim().length === 0) {
      throw new Error("Plugin action is missing a selected plugin");
    }
    if (
      action.pluginActionId === undefined ||
      action.pluginActionId.trim().length === 0
    ) {
      throw new Error("Plugin action is missing a selected plugin action");
    }
  }
}

function parseIncomingRunbookAction(
  action: JsonInputObject,
  fallback: { id: string; type?: RunbookActionType },
): DesktopRunbookActionRecord {
  const type = normalizeRunbookActionType(action.type, fallback.type);

  const nextAction = sanitizeRunbookAction({
    id: asString(action.id, fallback.id),
    type,
    title: asString(action.title),
    command: asOptionalString(action.command),
    prompt: asOptionalString(action.prompt),
    llmProviderKey: parseRunbookLlmProviderKey(action.llmProviderKey),
    llmModel: asOptionalString(action.llmModel),
    url: asOptionalString(action.url),
    method: parseRunbookHttpMethod(action.method),
    headers: normalizeRunbookHeaders(action.headers),
    body: asOptionalString(action.body),
    pluginId: asOptionalString(action.pluginId),
    pluginActionId: asOptionalString(action.pluginActionId),
    pluginInput: asOptionalString(action.pluginInput),
    pluginAuth: asOptionalString(action.pluginAuth),
    query: asOptionalString(action.query),
    sourceId: asOptionalString(action.sourceId),
    parameters: normalizeRunbookParameters(action.parameters),
    logFilter: normalizeRunbookLogFilter(action.logFilter),
    telemetryConfig: parseTelemetryConfig(
      type,
      action.telemetryConfig ?? action.body,
    ),
  });

  assertValidAction(nextAction);
  return nextAction;
}

function toRunbookAction(raw: DbRow): DesktopRunbookActionRecord {
  const type = normalizeRunbookActionType(raw.type);
  const isPluginAction = type === "plugin";
  let url = asOptionalString(raw.url);
  let body = asOptionalString(raw.body);
  let pluginId: string | undefined;
  let pluginActionId: string | undefined;
  let pluginInput: string | undefined;
  let pluginAuth: string | undefined;
  let query = asOptionalString(raw.query);
  let sourceId = asOptionalString(raw.sourceId);
  if (isPluginAction) {
    url = undefined;
    body = undefined;
    pluginId = asOptionalString(raw.sourceId);
    pluginActionId = asOptionalString(raw.query);
    pluginInput = asOptionalString(raw.body);
    pluginAuth = asOptionalString(raw.url);
    query = undefined;
    sourceId = undefined;
  }

  return sanitizeRunbookAction({
    id: asString(raw.id),
    type,
    title: asString(raw.title),
    command: asOptionalString(raw.command),
    prompt: asOptionalString(raw.prompt),
    llmProviderKey: parseRunbookLlmProviderKey(raw.llmProviderKey),
    llmModel: asOptionalString(raw.llmModel),
    url,
    method: parseRunbookHttpMethod(raw.method),
    headers: parseRunbookHeaders(raw.headersJson ?? raw.headers),
    body,
    pluginId,
    pluginActionId,
    pluginInput,
    pluginAuth,
    query,
    sourceId,
    parameters: parseRunbookParameters(raw.parametersJson ?? raw.parameters),
    logFilter: parseRunbookLogFilter(raw.logFilterJson ?? raw.logFilter),
    telemetryConfig: parseTelemetryConfig(
      type,
      raw.body ?? raw.telemetryConfig,
    ),
  });
}

function toRunbookRecord(
  rawRunbook: DbRow,
  actions: DesktopRunbookActionRecord[],
): DesktopRunbookRecord {
  return {
    id: asString(rawRunbook.id),
    title: asString(rawRunbook.title, "New Runbook"),
    description: asString(rawRunbook.description),
    idleTimeout: normalizeRunbookIdleTimeout(rawRunbook.idleTimeout),
    revisionNumber: Math.max(1, Number(rawRunbook.revisionNumber ?? 1)),
    actions,
    createdAt: asIsoString(rawRunbook.createdAt),
    updatedAt: asIsoString(rawRunbook.updatedAt),
  };
}

type RunbookActionPayload = DesktopRunbookContext["actions"][number]["payload"];

function applySharedActionPayload(action: DesktopRunbookActionRecord, payload: RunbookActionPayload): void {
  if (action.parameters !== undefined && action.parameters.length > 0) payload.parameters = action.parameters;
  if (action.logFilter !== undefined) payload.logFilter = action.logFilter;
}

function applyShellActionPayload(action: DesktopRunbookActionRecord, payload: RunbookActionPayload): void {
  if (action.command !== undefined && action.command.length > 0) payload.command = action.command;
}

function applyLlmActionPayload(action: DesktopRunbookActionRecord, payload: RunbookActionPayload): void {
  if (action.prompt !== undefined && action.prompt.length > 0) payload.prompt = action.prompt;
  if (action.llmProviderKey !== undefined) payload.llmProviderKey = action.llmProviderKey;
  if (action.llmModel !== undefined && action.llmModel.length > 0) payload.llmModel = action.llmModel;
}

function applyHttpActionPayload(action: DesktopRunbookActionRecord, payload: RunbookActionPayload): void {
  if (action.url !== undefined && action.url.length > 0) payload.url = action.url;
  if (action.method !== undefined) payload.method = action.method;
  if (action.headers !== undefined && action.headers.length > 0) payload.headers = action.headers;
  if (typeof action.body === "string") payload.body = action.body;
}

function applyPluginActionPayload(action: DesktopRunbookActionRecord, payload: RunbookActionPayload): void {
  if (action.pluginId !== undefined && action.pluginId.length > 0) payload.pluginId = action.pluginId;
  if (action.pluginActionId !== undefined && action.pluginActionId.length > 0) payload.pluginActionId = action.pluginActionId;
  if (typeof action.pluginInput === "string") payload.pluginInput = action.pluginInput;
}

function applyExternalSourceActionPayload(action: DesktopRunbookActionRecord, payload: RunbookActionPayload): void {
  if (action.query !== undefined && action.query.length > 0) payload.query = action.query;
  if (action.sourceId !== undefined && action.sourceId.length > 0) payload.sourceId = action.sourceId;
}

function actionPayload(action: DesktopRunbookActionRecord): RunbookActionPayload {
  const payload: RunbookActionPayload = {};
  applySharedActionPayload(action, payload);
  switch (action.type) {
    case "shell":
      applyShellActionPayload(action, payload);
      return payload;
    case "llm":
      applyLlmActionPayload(action, payload);
      return payload;
    case "http":
      applyHttpActionPayload(action, payload);
      return payload;
    case "plugin":
      applyPluginActionPayload(action, payload);
      return payload;
    case "external_source":
      applyExternalSourceActionPayload(action, payload);
      return payload;
    case "telemetry_existing_entry":
    case "data_source_query":
    case "telemetry_ingest":
    case "diagnosis":
      if (action.telemetryConfig !== undefined) payload.telemetryConfig = action.telemetryConfig;
      return payload;
    default:
      throw new Error(`Unsupported runbook action type: ${String(action.type)}`);
  }
}

function describeAction(action: DesktopRunbookActionRecord, order: number): string {
  let title = action.title;
  if (title.length === 0) {
    title = "Untitled action";
  }
  const base = `${String(order)}. [${action.type}] ${title}`;
  if (action.command !== undefined && action.command.length > 0) return `${base} -> ${action.command}`;
  if (action.prompt !== undefined && action.prompt.length > 0) return `${base} -> ${action.prompt}`;
  if (action.url !== undefined && action.url.length > 0) return `${base} -> ${action.method ?? "GET"} ${action.url}`;
  if (action.query !== undefined && action.query.length > 0) return `${base} -> ${action.query}`;
  if (action.sourceId !== undefined && action.sourceId.length > 0) return `${base} -> source:${action.sourceId}`;
  if (action.telemetryConfig?.needLabel !== undefined && action.telemetryConfig.needLabel.length > 0)
    return `${base} -> ${action.telemetryConfig.needLabel}`;
  if (action.telemetryConfig?.sourceId !== undefined && action.telemetryConfig.sourceId.length > 0)
    return `${base} -> source:${action.telemetryConfig.sourceId}`;
  return base;
}

function buildPurposeText(runbook: DesktopRunbookRecord): string {
  const lines = [`Runbook "${runbook.title}"`];
  if (runbook.description.trim().length > 0) {
    lines.push(runbook.description.trim());
  }
  if (runbook.actions.length > 0) {
    lines.push(
      `Ordered actions: ${runbook.actions
        .map((action, index) => describeAction(action, index + 1))
        .join(" | ")}`,
    );
  } else {
    lines.push("Ordered actions: none");
  }
  return lines.join("\n");
}

export class DesktopRunbookStore {
  private readonly errorSourcesRepository: SqliteErrorSourcesRepositoryAdapter;

  constructor(
    private readonly db: DesktopRunbookStoreDatabase,
    private readonly globalVariablesService: DesktopRunbookStoreGlobalVariablesService,
    private readonly errorSourceCredentialsStore?: ErrorSourceCredentialsStore,
  ) {
    this.errorSourcesRepository = new SqliteErrorSourcesRepositoryAdapter(db);
  }

  private async listActions(
    runbookId: string,
  ): Promise<DesktopRunbookActionRecord[]> {
    const rows = (await this.db.runbookAction.findMany({
      where: { runbookId },
      orderBy: { sortOrder: "asc" },
    }));

    return rows.map((row) => toRunbookAction(row));
  }

  private async hydrateRunbook(
    rawRunbook: DbRow,
  ): Promise<DesktopRunbookRecord> {
    return toRunbookRecord(rawRunbook, await this.listActions(asString(rawRunbook.id)));
  }

  async getRunbookRow(id: string): Promise<DbRow | null> {
    return this.db.runbook.findUnique({
      where: {
        id,
        deletedAt: null,
      },
    });
  }

  async getRunbookOrThrow(id: string): Promise<DesktopRunbookRecord> {
    const row = await this.getRunbookRow(id);
    if (row === null) {
      throw new Error(`Runbook not found: ${id}`);
    }
    return this.hydrateRunbook(row);
  }

  private async withTransaction<T>(operation: () => Promise<T>): Promise<T> {
    await this.db.$executeRawUnsafe("BEGIN");

    try {
      const result = await operation();
      await this.db.$executeRawUnsafe("COMMIT");
      return result;
    } catch (error) {
      try {
        await this.db.$executeRawUnsafe("ROLLBACK");
      } catch {
        // Rethrow the original failure; a failed rollback adds nothing.
      }
      throw error;
    }
  }

  private async bumpRevision(
    runbook: DesktopRunbookRecord,
  ): Promise<DesktopRunbookRecord> {
    const updated = await this.db.runbook.update({
      where: { id: runbook.id },
      data: {
        revisionNumber: runbook.revisionNumber + 1,
        updatedAt: new Date().toISOString(),
      },
    });
    return this.hydrateRunbook(updated);
  }

  async list(): Promise<DesktopRunbookRecord[]> {
    const rows = (await this.db.runbook.findMany({
      where: { deletedAt: null },
      orderBy: { createdAt: "desc" },
    }));

    const actionRows = await this.db.runbookAction.findMany({
      where: { runbookId: { in: rows.map((row) => asString(row.id)) } },
      orderBy: { sortOrder: "asc" },
    });
    const actionsByRunbookId = new Map<string, DesktopRunbookActionRecord[]>();
    for (const actionRow of actionRows) {
      const runbookId = asString(actionRow.runbookId);
      const actions = actionsByRunbookId.get(runbookId) ?? [];
      actions.push(toRunbookAction(actionRow));
      actionsByRunbookId.set(runbookId, actions);
    }

    return rows.map((row) =>
      toRunbookRecord(row, actionsByRunbookId.get(asString(row.id)) ?? []),
    );
  }

  async get(id: string): Promise<DesktopRunbookRecord | null> {
    const row = await this.getRunbookRow(id);
    if (row === null) return null;
    return this.hydrateRunbook(row);
  }

  /**
   * Approval recovery deliberately needs to see soft-deleted rows so it can
   * distinguish a user tombstone from a failed, never-visible create shell.
   * Normal runbook reads must continue to use get() and list().
   */
  async getIncludingDeleted(
    id: string,
  ): Promise<{ runbook: DesktopRunbookRecord; deletedAt: string | null } | null> {
    const row = await this.db.runbook.findUnique({ where: { id } });
    if (row === null) return null;
    return {
      runbook: await this.hydrateRunbook(row),
      deletedAt: asOptionalString(row.deletedAt) ?? null,
    };
  }

  async create(payload: JsonInputObject): Promise<DesktopRunbookRecord> {
    const id = asString(payload.id);
    const title = asString(payload.title, "New Runbook");
    const description = asString(payload.description);
    const hasIdleTimeout = Object.hasOwn(
      payload,
      "idleTimeout",
    );
    let idleTimeout: number | undefined;
    if (hasIdleTimeout) {
      idleTimeout = parseRunbookIdleTimeoutForUpdate(payload.idleTimeout);
    }
    const now = new Date().toISOString();

    const created = await this.db.runbook.create({
      data: {
        id,
        title,
        description,
        idleTimeout: idleTimeout ?? null,
        revisionNumber: 1,
        createdAt: now,
        updatedAt: now,
      },
    });

    return this.hydrateRunbook(created);
  }

  async updateMeta(
    payload: JsonInputObject,
  ): Promise<DesktopRunbookRecord> {
    const id = asString(payload.id);
    const current = await this.getRunbookOrThrow(id);
    let nextTitle = current.title;
    if (typeof payload.title === "string") {
      nextTitle = payload.title;
    }

    let nextDescription = current.description;
    if (typeof payload.description === "string") {
      nextDescription = payload.description;
    }

    const hasIdleTimeout = Object.hasOwn(
      payload,
      "idleTimeout",
    );
    let nextIdleTimeout = current.idleTimeout;
    if (hasIdleTimeout) {
      nextIdleTimeout = parseRunbookIdleTimeoutForUpdate(payload.idleTimeout);
    }

    if (
      nextTitle === current.title &&
      nextDescription === current.description &&
      nextIdleTimeout === current.idleTimeout
    ) {
      return current;
    }

    const updated = await this.db.runbook.update({
      where: { id },
      data: {
        title: nextTitle,
        description: nextDescription,
        idleTimeout: nextIdleTimeout ?? null,
      },
    });

    return this.bumpRevision(
      await this.hydrateRunbook(updated),
    );
  }

  async updateActions(
    payload: JsonInputObject | DesktopRunbookActionsUpdate,
  ): Promise<DesktopRunbookRecord> {
    const runbookId = asString(payload.runbookId);
    const current = await this.getRunbookOrThrow(runbookId);
    let actionInputs: Array<JsonInputObject> = [];
    if (Array.isArray(payload.actions)) {
      actionInputs = payload.actions.map((action) => asObject(action));
    }
    const now = new Date().toISOString();

    const nextActions = actionInputs.map((action, index) =>
      parseIncomingRunbookAction(action, {
        id: asString(action.id, current.actions[index]?.id ?? randomUUID()),
        type: current.actions[index]?.type,
      }),
    );

    await this.withTransaction(async () => {
      await this.db.runbookAction.deleteMany({
        where: { runbookId },
      });

      for (let index = 0; index < nextActions.length; index += 1) {
        const action = nextActions[index];
        let headersJson: string | null = null;
        if (action.headers !== undefined && action.headers.length > 0) {
          headersJson = JSON.stringify(action.headers);
        }

        let parametersJson: string | null = null;
        if (action.parameters !== undefined && action.parameters.length > 0) {
          parametersJson = JSON.stringify(action.parameters);
        }

        let logFilterJson: string | null = null;
        if (action.logFilter !== undefined) {
          logFilterJson = JSON.stringify(action.logFilter);
        }

        await this.db.runbookAction.create({
          data: {
            id: action.id,
            runbookId,
            sortOrder: index,
            type: action.type,
            title: action.title,
            command: action.command ?? null,
            prompt: action.prompt ?? null,
            llmProviderKey: action.llmProviderKey ?? null,
            llmModel: action.llmModel ?? null,
            url: serializeStoredRunbookActionUrl(action),
            method: action.method ?? null,
            headersJson,
            body: serializeRunbookActionBody(action),
            query: serializeStoredRunbookActionQuery(action),
            sourceId: serializeStoredRunbookActionSourceId(action),
            parametersJson,
            logFilterJson,
            createdAt: now,
            updatedAt: now,
          },
        });
      }

      await this.db.runbook.update({
        where: { id: runbookId },
        data: {
          revisionNumber: current.revisionNumber + 1,
          updatedAt: now,
        },
      });
    });

    return this.getRunbookOrThrow(runbookId);
  }

  async saveAction(
    payload: JsonInputObject,
  ): Promise<DesktopRunbookRecord> {
    const runbookId = asString(payload.runbookId);
    const action = asObject(payload.action);
    const actionId = asString(action.id);
    const current = await this.getRunbookOrThrow(runbookId);
    const existing = current.actions.find((item) => item.id === actionId);
    const now = new Date().toISOString();

    if (existing !== undefined) {
      const nextAction = parseIncomingRunbookAction(action, {
        id: actionId,
        type: existing.type,
      });

      await this.db.runbookAction.update({
        where: { id: actionId, runbookId },
        data: {
          type: nextAction.type,
          title: nextAction.title,
          command: nextAction.command ?? null,
          prompt: nextAction.prompt ?? null,
          llmProviderKey: nextAction.llmProviderKey ?? null,
          llmModel: nextAction.llmModel ?? null,
          url: serializeStoredRunbookActionUrl(nextAction),
          method: nextAction.method ?? null,
          headersJson: serializeOptionalJson(nextAction.headers),
          body: serializeRunbookActionBody(nextAction),
          query: serializeStoredRunbookActionQuery(nextAction),
          sourceId: serializeStoredRunbookActionSourceId(nextAction),
          parametersJson: serializeOptionalJson(nextAction.parameters),
          logFilterJson: serializeOptionalJson(nextAction.logFilter),
          updatedAt: now,
        },
      });

      return this.bumpRevision(await this.getRunbookOrThrow(runbookId));
    }

    const requestedSortOrder = Number(action.sortOrder);
    const nextAction = parseIncomingRunbookAction(action, {
      id: actionId,
    });
    let insertAt = current.actions.length;
    if (Number.isFinite(requestedSortOrder)) {
      insertAt = Math.max(0, Math.min(current.actions.length, requestedSortOrder));
    }

    for (
      let index = current.actions.length - 1;
      index >= insertAt;
      index -= 1
    ) {
      const item = current.actions[index];
      await this.db.runbookAction.update({
        where: { id: item.id, runbookId },
        data: {
          sortOrder: index + 1,
          updatedAt: now,
        },
      });
    }

    await this.db.runbookAction.create({
      data: {
        id: actionId,
        runbookId,
        sortOrder: insertAt,
        type: nextAction.type,
        title: nextAction.title,
        command: nextAction.command ?? null,
        prompt: nextAction.prompt ?? null,
        llmProviderKey: nextAction.llmProviderKey ?? null,
        llmModel: nextAction.llmModel ?? null,
        url: serializeStoredRunbookActionUrl(nextAction),
        method: nextAction.method ?? null,
        headersJson: serializeOptionalJson(nextAction.headers),
        body: serializeRunbookActionBody(nextAction),
        query: serializeStoredRunbookActionQuery(nextAction),
        sourceId: serializeStoredRunbookActionSourceId(nextAction),
        parametersJson: serializeOptionalJson(nextAction.parameters),
        logFilterJson: serializeOptionalJson(nextAction.logFilter),
        createdAt: now,
        updatedAt: now,
      },
    });

    return this.bumpRevision(await this.getRunbookOrThrow(runbookId));
  }

  async deleteAction(
    payload: JsonInputObject,
  ): Promise<DesktopRunbookRecord> {
    const runbookId = asString(payload.runbookId);
    const actionId = asString(payload.actionId);
    const current = await this.getRunbookOrThrow(runbookId);
    const targetIndex = current.actions.findIndex(
      (action) => action.id === actionId,
    );
    if (targetIndex === -1) {
      return current;
    }

    const now = new Date().toISOString();
    await this.db.runbookAction.delete({
      where: { id: actionId, runbookId },
    });

    for (
      let index = targetIndex + 1;
      index < current.actions.length;
      index += 1
    ) {
      const item = current.actions[index];
      await this.db.runbookAction.update({
        where: { id: item.id, runbookId },
        data: {
          sortOrder: index - 1,
          updatedAt: now,
        },
      });
    }

    return this.bumpRevision(await this.getRunbookOrThrow(runbookId));
  }

  async reorderActions(
    payload: JsonInputObject,
  ): Promise<DesktopRunbookRecord> {
    const runbookId = asString(payload.runbookId);
    let actionIdsInOrder: string[] = [];
    if (Array.isArray(payload.actionIdsInOrder)) {
      actionIdsInOrder = payload.actionIdsInOrder.map((item) => String(item));
    }
    const current = await this.getRunbookOrThrow(runbookId);
    const currentIds = current.actions.map((action) => action.id);

    if (
      actionIdsInOrder.length !== currentIds.length ||
      currentIds.some((id) => !actionIdsInOrder.includes(id))
    ) {
      throw new Error(
        "Runbook action reorder payload does not match current runbook actions",
      );
    }

    if (currentIds.every((id, index) => actionIdsInOrder[index] === id)) {
      return current;
    }

    const now = new Date().toISOString();
    for (let index = 0; index < actionIdsInOrder.length; index += 1) {
      await this.db.runbookAction.update({
        where: { id: actionIdsInOrder[index], runbookId },
        data: {
          sortOrder: index,
          updatedAt: now,
        },
      });
    }

    return this.bumpRevision(await this.getRunbookOrThrow(runbookId));
  }

  async remove(payload: JsonInputObject): Promise<{ ok: true }> {
    const id = asString(payload.id);
    await this.db.runbook.updateMany({
      where: { id },
      data: {
        deletedAt: new Date().toISOString(),
      },
    });
    return { ok: true };
  }

  /**
   * Permanently remove a runbook shell that was never exposed to an operator.
   * This is intentionally separate from remove(), which is the user-facing
   * tombstone operation and must remain merge-safe.
   */
  async purge(payload: JsonInputObject): Promise<{ ok: true }> {
    const id = asString(payload.id);
    await this.withTransaction(async () => {
      await this.db.runbookAction.deleteMany({ where: { runbookId: id } });
      await this.db.runbook.delete({ where: { id } });
    });
    return { ok: true };
  }

  async exportRunbooks(
    payload: JsonInputObject,
  ): Promise<DesktopRunbookExportArtifactV1> {
    let ids: string[] = [];
    if (Array.isArray(payload.ids)) {
      ids = payload.ids
        .map((item) => String(item).trim())
        .filter((item) => item.length > 0);
    }
    const includeGlobals = payload.includeGlobals === true;

    if (ids.length === 0) {
      throw new Error("At least one runbook id is required for export");
    }

    const uniqueIds = [...new Set(ids)];
    const runbooks = await Promise.all(
      uniqueIds.map((id) => this.getRunbookOrThrow(id)),
    );
    const referencedSourceIds = [
      ...new Set(
        runbooks.flatMap((runbook) =>
          runbook.actions
            .map((action) => action.sourceId?.trim() ?? "")
            .filter((sourceId) => sourceId.length > 0),
        ),
      ),
    ];
    let referencedSources: Array<
      Awaited<ReturnType<SqliteErrorSourcesRepositoryAdapter["findById"]>>
    > = [];
    if (referencedSourceIds.length > 0) {
      referencedSources = await Promise.all(
        referencedSourceIds.map((sourceId) =>
          this.errorSourcesRepository.findById(sourceId),
        ),
      );
    }
    const referencedSourcesById = new Map(
      referencedSources
        .filter(
          (source): source is NonNullable<(typeof referencedSources)[number]> =>
            source !== null,
        )
        .map((source) => [source.id, source]),
    );
    const sourceRefsById = buildArtifactSourceRefs(referencedSourcesById);
    const exportedRunbooks = runbooks.map((runbook) => {
      const exportedRunbook: DesktopRunbookExportArtifactV1["runbooks"][number] = {
        title: runbook.title,
        actions: runbook.actions.map((action) => {
          let sourceRef: string | undefined;
          let sourceName: string | undefined;
          let sourceType: DesktopRunbookExportArtifactV1["runbooks"][number]["actions"][number]["sourceType"];
          if (action.sourceId !== undefined) {
            sourceRef = sourceRefsById.get(action.sourceId);
            sourceName = referencedSourcesById.get(action.sourceId)?.name;
            const parsedSourceType = errorSourceTypeSchema.safeParse(
              referencedSourcesById.get(action.sourceId)?.sourceType,
            );
            if (parsedSourceType.success) {
              sourceType = parsedSourceType.data;
            }
          }

          return {
            type: action.type,
            title: action.title,
            command: action.command,
            prompt: action.prompt,
            llmProviderKey: action.llmProviderKey,
            llmModel: action.llmModel,
            url: action.url,
            method: action.method,
            headers: action.headers,
            body: action.body,
            pluginId: action.pluginId,
            pluginActionId: action.pluginActionId,
            pluginInput: action.pluginInput,
            query: action.query,
            sourceRef,
            sourceName,
            sourceType,
            parameters: action.parameters?.map((parameter) => ({
              key: parameter.key,
              label: parameter.label,
              description: parameter.description,
              defaultValue: parameter.defaultValue,
              required: parameter.required,
              secure: parameter.secure,
            })),
            logFilter: action.logFilter,
            telemetryConfig: action.telemetryConfig,
          };
        }),
      };
      if (runbook.description.length > 0) {
        exportedRunbook.description = runbook.description;
      }
      if (typeof runbook.idleTimeout === "number") {
        exportedRunbook.idleTimeout = runbook.idleTimeout;
      }
      return exportedRunbook;
    });
    let globals: DesktopRunbookExportArtifactV1["globals"];
    if (includeGlobals) {
      globals = await this.buildExportGlobals(exportedRunbooks);
    }
    const externalSources = await this.buildExportExternalSources(
      referencedSourcesById,
      sourceRefsById,
    );

    const artifact: DesktopRunbookExportArtifactV1 = {
      format: "bitsentry.runbooks.export",
      version: 1,
      exportedAt: new Date().toISOString(),
      exportedBy: {
        product: "bitsentry-desktop",
        runtime: "desktop",
      },
      runbooks: exportedRunbooks,
    };

    if (globals !== undefined && globals.length > 0) {
      artifact.globals = globals;
    }
    if (externalSources.length > 0) {
      artifact.externalSources = externalSources;
    }

    return artifact;
  }

  private validateRunbookImportActionSources(
    runbooks: DesktopExportedRunbook[],
    artifactExternalSourcesByRef: Map<string, DesktopExternalSourceExport>,
  ): void {
    for (const runbook of runbooks) {
      for (const action of runbook.actions) {
        if (action.type !== "external_source") continue;
        const sourceRef = action.sourceRef?.trim();
        if (sourceRef === undefined || sourceRef.length === 0) {
          throw new Error(`External Source action "${action.title}" is missing sourceRef in the import YAML.`);
        }
        if (!artifactExternalSourcesByRef.has(sourceRef)) {
          throw new Error(`External Source action "${action.title}" references sourceRef "${sourceRef}" but the import YAML does not define it under externalSources.`);
        }
      }
    }
  }

  private validateRunbookImportArtifact(
    artifact: DesktopRunbookExportArtifactV1,
  ): Map<string, DesktopExternalSourceExport> {
    const artifactExternalSourcesByRef = new Map<string, DesktopExternalSourceExport>();
    for (const externalSource of artifact.externalSources ?? []) {
      const sourceRef = externalSource.ref.trim();
      if (sourceRef.length === 0) {
        throw new Error("Artifact externalSources entries must include a non-empty ref");
      }
      if (artifactExternalSourcesByRef.has(sourceRef)) {
        throw new Error(`Artifact includes duplicate external source ref "${sourceRef}"`);
      }
      artifactExternalSourcesByRef.set(sourceRef, externalSource);
    }
    this.validateRunbookImportActionSources(artifact.runbooks, artifactExternalSourcesByRef);
    return artifactExternalSourcesByRef;
  }

  private collectRunbookImportActionWarnings(
    action: DesktopExportedRunbook["actions"][number],
    importedExternalSources: ImportedExternalSourcesState,
    warnings: Set<string>,
  ): void {
    if (typeof action.timeout === "number") {
      warnings.add(`Action "${action.title}" includes a timeout that is not stored in BitSentry Desktop yet.`);
    }
    if (isTelemetryActionType(action.type)) {
      warnings.add(`Action "${action.title}" uses ${action.type} and will need review in BitSentry Desktop before execution.`);
    }
    const sourceRef = action.sourceRef?.trim();
    if (sourceRef === undefined || sourceRef.length === 0) return;
    let sourceLabel = sourceRef;
    const sourceName = action.sourceName?.trim();
    if (sourceName !== undefined && sourceName.length > 0) sourceLabel = sourceName;
    const importedSourceId = importedExternalSources.sourceIdByRef.get(sourceRef);
    let sourceWarning = `Action "${action.title}" references external source "${sourceLabel}" and should be reviewed in the target environment.`;
    if (importedSourceId !== undefined) {
      sourceWarning = `Action "${action.title}" was resolved against external source "${sourceLabel}".`;
    }
    warnings.add(sourceWarning);
  }

  private collectRunbookImportWarnings(
    exportedRunbook: DesktopExportedRunbook,
    importedExternalSources: ImportedExternalSourcesState,
  ) {
    let requestedTitle = exportedRunbook.title.trim();
    if (requestedTitle.length === 0) requestedTitle = "Imported runbook";
    const warnings = new Set<string>();
    if (exportedRunbook.tags !== undefined && exportedRunbook.tags.length > 0) {
      warnings.add(`Runbook "${requestedTitle}" includes tags that are not stored in BitSentry Desktop yet.`);
    }
    const referencedGlobals = collectRunbookGlobalReferences(exportedRunbook);
    if (referencedGlobals.length > 0) {
      warnings.add(`Runbook references globals: ${referencedGlobals.join(", ")}`);
    }
    for (const action of exportedRunbook.actions) {
      this.collectRunbookImportActionWarnings(action, importedExternalSources, warnings);
    }
    return { requestedTitle, warnings };
  }

  private buildRunbookImportFingerprint(
    exportedRunbook: DesktopExportedRunbook,
    context: RunbookImportLoopContext,
  ): string {
    return buildRunbookFingerprint(
      exportedRunbook.actions.map((action) => ({
        type: action.type,
        title: action.title,
        command: action.command,
        prompt: action.prompt,
        llmProviderKey: normalizeImportedFingerprintLlmProviderKey(action.llmProviderKey),
        llmModel: action.llmModel,
        url: action.url,
        method: action.method,
        headers: action.headers,
        body: action.body,
        pluginId: action.pluginId,
        pluginActionId: action.pluginActionId,
        pluginInput: action.pluginInput,
        pluginAuth: action.pluginAuth,
        query: action.query,
        sourceId: sourceIdFromArtifactRef(
          action.sourceRef,
          context.importedExternalSources.sourceIdByRef,
        ),
        sourceRef: action.sourceRef,
        parameters: normalizeRunbookParameters(action.parameters),
        logFilter: action.logFilter,
        telemetryConfig: normalizeTelemetryConfig(action.telemetryConfig),
      })),
      (sourceId) => context.resolvedSourceFingerprintsById.get(sourceId),
    );
  }

  private async createRunbookImportActions(
    exportedRunbook: DesktopExportedRunbook,
    runbookId: string,
    now: string,
    importedExternalSources: ImportedExternalSourcesState,
  ): Promise<void> {
    for (let index = 0; index < exportedRunbook.actions.length; index += 1) {
      const action = exportedRunbook.actions[index];
      const normalizedParameters = normalizeRunbookParameters(action.parameters);
      let body = action.body ?? null;
      let url = action.url ?? null;
      let query = action.query ?? null;
      if (isTelemetryActionType(action.type) && action.telemetryConfig !== undefined) {
        body = JSON.stringify(action.telemetryConfig);
      }
      let sourceId: string | null = null;
      if (action.type === "plugin") {
        body = action.pluginInput ?? null;
        url = null;
        if (typeof action.pluginAuth === "string" && action.pluginAuth.trim().length > 0) {
          url = action.pluginAuth;
        }
        query = action.pluginActionId ?? null;
        sourceId = action.pluginId ?? null;
      } else if (action.sourceRef !== undefined && action.sourceRef.length > 0) {
        sourceId = importedExternalSources.sourceIdByRef.get(action.sourceRef) ?? null;
      }
      await this.db.runbookAction.create({
        data: {
          id: randomUUID(),
          runbookId,
          sortOrder: index,
          type: action.type,
          title: action.title,
          command: action.command ?? null,
          prompt: action.prompt ?? null,
          llmProviderKey: action.llmProviderKey ?? null,
          llmModel: action.llmModel ?? null,
          url,
          method: action.method ?? null,
          headersJson: serializeOptionalJson(action.headers),
          body,
          query,
          sourceId,
          parametersJson: serializeOptionalJson(normalizedParameters),
          logFilterJson: serializeOptionalJson(action.logFilter),
          createdAt: now,
          updatedAt: now,
        },
      });
    }
  }

  private async persistImportedRunbook(
    exportedRunbook: DesktopExportedRunbook,
    importedTitle: string,
    runbookFingerprint: string,
    warnings: Set<string>,
    context: RunbookImportLoopContext,
  ): Promise<void> {
    const runbookId = randomUUID();
    const now = new Date().toISOString();
    let createdRunbook = false;
    try {
      await this.db.runbook.create({
        data: {
          id: runbookId,
          title: importedTitle,
          description: exportedRunbook.description ?? "",
          idleTimeout: normalizeRunbookIdleTimeout(exportedRunbook.idleTimeout) ?? null,
          revisionNumber: 1,
          createdAt: now,
          updatedAt: now,
        },
      });
      createdRunbook = true;
      await this.createRunbookImportActions(
        exportedRunbook,
        runbookId,
        now,
        context.importedExternalSources,
      );
      context.existingTitles.add(importedTitle);
      context.existingRunbookByFingerprint.set(runbookFingerprint, {
        id: runbookId,
        title: importedTitle,
        description: exportedRunbook.description ?? "",
        idleTimeout: normalizeRunbookIdleTimeout(exportedRunbook.idleTimeout),
        revisionNumber: 1,
        actions: [],
        createdAt: now,
        updatedAt: now,
      });
      context.summary.imported += 1;
      context.summary.results.push({
        title: importedTitle,
        status: "imported",
        runbookId,
        warnings: warningsForResult(warnings),
      });
      context.summary.warnings.push(...warnings);
    } catch (error) {
      if (createdRunbook) {
        await this.db.runbookAction.deleteMany({ where: { runbookId } });
        await this.db.runbook.delete({ where: { id: runbookId } }).catch(() => {});
      }
      context.summary.failed += 1;
      let failureReason = "Failed to import runbook";
      if (error instanceof Error) failureReason = error.message;
      context.summary.results.push({
        title: importedTitle,
        status: "failed",
        reason: failureReason,
        warnings: warningsForResult(warnings),
      });
      context.summary.warnings.push(...warnings);
    }
  }

  private async importExportedRunbook(
    exportedRunbook: DesktopExportedRunbook,
    context: RunbookImportLoopContext,
  ): Promise<void> {
    const { requestedTitle, warnings } = this.collectRunbookImportWarnings(
      exportedRunbook,
      context.importedExternalSources,
    );
    const runbookFingerprint = this.buildRunbookImportFingerprint(exportedRunbook, context);
    const matchingRunbook = context.existingRunbookByFingerprint.get(runbookFingerprint);
    if (matchingRunbook !== undefined && context.conflictPolicy === "skip") {
      context.summary.skipped += 1;
      context.summary.results.push({
        title: requestedTitle,
        status: "skipped",
        runbookId: matchingRunbook.id,
        reason: `same runbook actions already exist in "${matchingRunbook.title}"`,
        warnings: warningsForResult(warnings),
      });
      context.summary.warnings.push(...warnings);
      return;
    }
    if (context.existingTitles.has(requestedTitle) && context.conflictPolicy === "skip") {
      context.summary.skipped += 1;
      context.summary.results.push({
        title: requestedTitle,
        status: "skipped",
        reason: "title conflict",
        warnings: warningsForResult(warnings),
      });
      context.summary.warnings.push(...warnings);
      return;
    }
    let importedTitle = requestedTitle;
    if (context.conflictPolicy === "duplicate") {
      importedTitle = createImportedRunbookTitle(requestedTitle, context.existingTitles);
    }
    if (!context.dryRun) {
      await this.persistImportedRunbook(
        exportedRunbook,
        importedTitle,
        runbookFingerprint,
        warnings,
        context,
      );
      return;
    }
    const runbookId = randomUUID();
    const now = new Date().toISOString();
    context.summary.imported += 1;
    context.existingTitles.add(importedTitle);
    context.existingRunbookByFingerprint.set(runbookFingerprint, {
      id: runbookId,
      title: importedTitle,
      description: exportedRunbook.description ?? "",
      idleTimeout: normalizeRunbookIdleTimeout(exportedRunbook.idleTimeout),
      revisionNumber: 1,
      actions: [],
      createdAt: now,
      updatedAt: now,
    });
    context.summary.results.push({
      title: importedTitle,
      status: "imported",
      warnings: warningsForResult(warnings),
    });
    context.summary.warnings.push(...warnings);
  }

  private async createRunbookImportSummary(
    artifact: DesktopRunbookExportArtifactV1,
    options: ReturnType<typeof normalizeRunbookImportOptions>,
  ): Promise<RunbookImportSummary> {
    const summary: RunbookImportSummary = {
      imported: 0,
      skipped: 0,
      failed: 0,
      warnings: [],
      results: [],
    };
    if (artifact.globals !== undefined && artifact.globals.length > 0) {
      if (options.includeGlobals) {
        summary.warnings.push("Artifact includes referenced globals and will import missing ones without overwriting existing values.");
      } else {
        summary.warnings.push("Artifact globals were ignored because includeGlobals is disabled.");
      }
    }
    if (artifact.externalSources !== undefined && artifact.externalSources.length > 0) {
      summary.warnings.push("Artifact includes referenced external sources. Matching local sources will be reused by fingerprint, and missing ones require credentials in the YAML.");
    }
    if (options.includeGlobals && artifact.globals !== undefined && artifact.globals.length > 0) {
      const globalWarnings = await this.importGlobalsFromArtifact(artifact.globals, {
        dryRun: options.dryRun,
      });
      summary.warnings.push(...globalWarnings);
    }
    return summary;
  }

  async importRunbooks(
    payload: ImportRunbooksInput,
  ): Promise<RunbookImportSummary> {
    const artifact = payload.artifact;
    const normalizedOptions = normalizeRunbookImportOptions(payload.options);

    if (artifact === undefined) {
      throw new Error("Runbook import artifact is required");
    }

    if (normalizedOptions.conflictPolicy === "overwrite") {
      throw new Error(
        'conflictPolicy "overwrite" is not supported yet for BitSentry Desktop import',
      );
    }

    const existingRunbooks = await this.list();
    const existingSources = await this.errorSourcesRepository.findMany();
    const existingTitles = new Set(
      existingRunbooks.map((runbook) => runbook.title),
    );
    const existingSourceFingerprintsById = new Map(
      existingSources.map((source) => [
        source.id,
        buildExternalSourceFingerprint(
          source.sourceType,
          source.configuration,
          readExternalSourcePluginId(asObject(source.additionalMetadata)),
        ),
      ]),
    );
    const existingRunbookByFingerprint = new Map(
      existingRunbooks.map((runbook) => [
        buildRunbookFingerprint(
          runbook.actions,
          (sourceId) =>
            existingSourceFingerprintsById.get(sourceId) ??
            `missing:${sourceId}`,
        ),
        runbook,
      ]),
    );
    const referencedArtifactSourceRefs = collectReferencedArtifactSourceRefs(
      artifact.runbooks,
    );
    const artifactExternalSourcesByRef = this.validateRunbookImportArtifact(artifact);

    const summary = await this.createRunbookImportSummary(artifact, normalizedOptions);

    const referencedArtifactExternalSources = referencedArtifactSourceRefs
      .map((sourceRef) => artifactExternalSourcesByRef.get(sourceRef))
      .filter(
        (
          externalSource,
        ): externalSource is NonNullable<
          DesktopRunbookExportArtifactV1["externalSources"]
        >[number] => externalSource !== undefined,
      );
    let importedExternalSources = {
      sourceIdByRef: new Map<string, string>(),
      sourceFingerprintByRef: new Map<string, string>(),
      warnings: [] as string[],
    };
    if (referencedArtifactExternalSources.length > 0) {
      importedExternalSources = await this.importExternalSourcesFromArtifact(
        referencedArtifactExternalSources,
        {
          dryRun: normalizedOptions.dryRun,
          existingSources,
        },
      );
    }
    summary.warnings.push(...importedExternalSources.warnings);
    const resolvedSourceFingerprintsById = new Map(
      existingSourceFingerprintsById,
    );
    for (const [
      sourceRef,
      resolvedSourceId,
    ] of importedExternalSources.sourceIdByRef) {
      const fingerprint =
        importedExternalSources.sourceFingerprintByRef.get(sourceRef);
      if (fingerprint !== undefined && fingerprint.length > 0) {
        resolvedSourceFingerprintsById.set(resolvedSourceId, fingerprint);
      }
    }

    const context: RunbookImportLoopContext = {
      summary,
      conflictPolicy: normalizedOptions.conflictPolicy,
      dryRun: normalizedOptions.dryRun,
      existingTitles,
      existingRunbookByFingerprint,
      importedExternalSources,
      resolvedSourceFingerprintsById,
    };
    for (const exportedRunbook of artifact.runbooks) {
      await this.importExportedRunbook(exportedRunbook, context);
    }

    summary.warnings = [...new Set(summary.warnings)];
    return summary;
  }

  async exportContext(
    payload: JsonInputObject,
  ): Promise<DesktopRunbookContext> {
    const id = asString(payload.id);
    const runbook = await this.getRunbookOrThrow(id);
    const counts = createEmptyActionTypeCounts();

    for (const action of runbook.actions) {
      counts[action.type] += 1;
    }

    const globalReferences = await this.buildGlobalReferencesFromActions(
      runbook.actions.map((action) => ({
        type: action.type,
        title: action.title,
        command: action.command,
        prompt: action.prompt,
        url: action.url,
        body: action.body,
        query: action.query,
        headers: action.headers,
      })),
    );

    const context: DesktopRunbookContext = {
      format: "bitsentry.runbook.context",
      version: 1,
      runbook: {
        id: runbook.id,
        title: runbook.title,
        description: runbook.description,
        revisionNumber: runbook.revisionNumber,
        updatedAt: runbook.updatedAt,
        actionCount: runbook.actions.length,
      },
      summary: {
        purposeText: buildPurposeText(runbook),
        actionTypeCounts: counts,
        orderedActionTitles: runbook.actions.map((action) => action.title),
      },
      actions: runbook.actions.map((action, index) => ({
        id: action.id,
        order: index + 1,
        type: action.type,
        title: action.title,
        payload: actionPayload(action),
      })),
    };

    if (globalReferences.length > 0) {
      context.globalReferences = globalReferences;
    }

    return context;
  }

  private buildExportExternalSources(
    sourcesById: Map<
      string,
      Awaited<ReturnType<SqliteErrorSourcesRepositoryAdapter["findById"]>>
    >,
    sourceRefsById: Map<string, string>,
  ): Promise<NonNullable<DesktopRunbookExportArtifactV1["externalSources"]>> {
    return Promise.all([...sourcesById.values()]
      .filter((source): source is NonNullable<typeof source> => source !== null)

      .map(async (source) => {
        const accessTokenRef = source.accessTokenRef?.trim();
        const refreshTokenRef = source.refreshTokenRef?.trim();
        let encryptedCredentials: Awaited<ReturnType<ErrorSourceCredentialsStore["get"]>> = {
          accessToken: null,
          refreshToken: null,
        };
        if (this.errorSourceCredentialsStore !== undefined) {
          encryptedCredentials = await this.errorSourceCredentialsStore.get(source.id);
        }
        const hasAccessTokenRef =
          (accessTokenRef !== undefined && accessTokenRef.length > 0) ||
          (encryptedCredentials.accessToken?.trim().length ?? 0) > 0;
        const hasRefreshTokenRef =
          (refreshTokenRef !== undefined && refreshTokenRef.length > 0) ||
          (encryptedCredentials.refreshToken?.trim().length ?? 0) > 0;
        const pluginId = readExternalSourcePluginId(asObject(source.additionalMetadata));
        const exportedSource: NonNullable<
          DesktopRunbookExportArtifactV1["externalSources"]
        >[number] = {
          ref: sourceRefsById.get(source.id) ?? source.id,
          pluginId,
          sourceType: source.sourceType,
          name: source.name,
          configuration: sanitizeExportedErrorSourceConfiguration(
            source.configuration,
          ),
          logLevelThreshold: source.logLevelThreshold,
          syncEnabled: source.syncEnabled,
          autoDiagnosisEnabled: source.autoDiagnosisEnabled,
          credentialsRedacted: hasAccessTokenRef || hasRefreshTokenRef,
        };

        if (
          hasAccessTokenRef ||
          hasRefreshTokenRef ||
          source.expiresAt !== null ||
          source.grantedScopes.length > 0
        ) {
          const credentials: NonNullable<typeof exportedSource.credentials> = {
          };
          if (hasAccessTokenRef) {
            credentials.authToken = "";
          }
          if (hasRefreshTokenRef) {
            credentials.refreshToken = "";
          }
          if (source.expiresAt !== null) {
            credentials.expiresAt = source.expiresAt;
          }
          if (source.grantedScopes.length > 0) {
            credentials.grantedScopes = source.grantedScopes;
          }
          exportedSource.credentials = credentials;
        }

        return exportedSource;
      }));
  }

  private async importExternalSourcesFromArtifact(
    externalSources: NonNullable<
      DesktopRunbookExportArtifactV1["externalSources"]
    >,
    options?: {
      dryRun?: boolean;
      existingSources?: Awaited<
        ReturnType<SqliteErrorSourcesRepositoryAdapter["findMany"]>
      >;
    },
  ): Promise<{
    sourceIdByRef: Map<string, string>;
    sourceFingerprintByRef: Map<string, string>;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    const existingSources =
      options?.existingSources ??
      (await this.errorSourcesRepository.findMany());
    const existingBySignature = new Map(
      existingSources.map((source) => [
        buildExternalSourceFingerprint(
          source.sourceType,
          source.configuration,
          readExternalSourcePluginId(asObject(source.additionalMetadata)),
        ),
        source,
      ]),
    );
    const sourceIdByRef = new Map<string, string>();
    const sourceFingerprintByRef = new Map<string, string>();

    for (const externalSource of externalSources) {
      const result = await this.importExternalSourceFromArtifact(
        externalSource,
        options ?? {},
        existingBySignature,
      );
      sourceIdByRef.set(externalSource.ref, result.sourceId);
      sourceFingerprintByRef.set(externalSource.ref, result.fingerprint);
      if (result.warning !== undefined) {
        warnings.push(result.warning);
      }
    }

    return {
      sourceIdByRef,
      sourceFingerprintByRef,
      warnings,
    };
  }

  private async importExternalSourceFromArtifact(
    externalSource: DesktopExternalSourceExport,
    options: { dryRun?: boolean },
    existingBySignature: Map<string, DesktopErrorSource>,
  ): Promise<{
    sourceId: string;
    fingerprint: string;
    warning?: string;
  }> {
    const sanitizedConfiguration = sanitizeExportedErrorSourceConfiguration(
      externalSource.configuration,
    );
    const fingerprint = buildExternalSourceFingerprint(
      externalSource.sourceType,
      sanitizedConfiguration,
      externalSource.pluginId,
    );
    const existing = existingBySignature.get(fingerprint);
    if (existing !== undefined) {
      return { sourceId: existing.id, fingerprint };
    }

    const credentials = normalizeExportedExternalSourceCredentials(
      externalSource.credentials,
    );

    if (options.dryRun === true) {
      const dryRunSource: DesktopErrorSource = {
        id: externalSource.ref,
        sourceType: externalSource.sourceType,
        name: externalSource.name,
        accessTokenRef: credentials.authToken ?? null,
        refreshTokenRef: credentials.refreshToken ?? null,
        expiresAt: credentials.expiresAt ?? null,
        grantedScopes: credentials.grantedScopes ?? [],
        configuration: sanitizedConfiguration,
        logLevelThreshold: externalSource.logLevelThreshold ?? "error",
        additionalMetadata: buildExternalSourceAdditionalMetadata(
          externalSource.pluginId,
        ),
        syncEnabled: externalSource.syncEnabled ?? true,
        autoDiagnosisEnabled: externalSource.autoDiagnosisEnabled ?? false,
        lastSyncAt: null,
        lastSyncStatus: null,
        lastSyncError: null,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      };
      existingBySignature.set(fingerprint, dryRunSource);
      return {
        sourceId: externalSource.ref,
        fingerprint,
        warning: `Would create external source "${externalSource.name}" from the YAML credentials.`,
      };
    }

    const hasCredentials =
      credentials.authToken !== undefined ||
      credentials.refreshToken !== undefined;
    if (hasCredentials && this.errorSourceCredentialsStore === undefined) {
      throw new Error(
        "Importing external-source credentials requires encrypted credential storage.",
      );
    }
    const sourceId = hasCredentials ? randomUUID() : undefined;
    if (sourceId !== undefined) {
      await this.errorSourceCredentialsStore?.set(sourceId, {
        accessToken: credentials.authToken ?? null,
        refreshToken: credentials.refreshToken ?? null,
      });
    }
    let created;
    try {
      created = await this.errorSourcesRepository.create({
        id: sourceId,
        sourceType: externalSource.sourceType,
        name: externalSource.name,
        accessTokenRef: null,
        refreshTokenRef: null,
        expiresAt: credentials.expiresAt ?? null,
        grantedScopes: credentials.grantedScopes ?? [],
        configuration: sanitizedConfiguration,
        logLevelThreshold: externalSource.logLevelThreshold,
        additionalMetadata: buildExternalSourceAdditionalMetadata(
          externalSource.pluginId,
        ),
        syncEnabled: externalSource.syncEnabled,
        autoDiagnosisEnabled: externalSource.autoDiagnosisEnabled,
      });
    } catch (error) {
      if (sourceId !== undefined) {
        await this.errorSourceCredentialsStore?.clear(sourceId);
      }
      throw error;
    }
    existingBySignature.set(fingerprint, created);
    return {
      sourceId: created.id,
      fingerprint,
    };
  }

  private async buildGlobalReferencesFromActions(
    actions: Array<{
      command?: string;
      prompt?: string;
      url?: string;
      body?: string;
      query?: string;
      headers?: RunbookHttpHeader[];
      title: string;
      type: RunbookActionType;
    }>,
  ): Promise<NonNullable<DesktopRunbookContext["globalReferences"]>> {
    const references = collectRunbookGlobalReferences({ actions });
    if (references.length === 0) {
      return [];
    }

    const globals = await this.globalVariablesService.list();
    const globalsByKey = new Map(
      globals.map((globalVariable) => [globalVariable.key, globalVariable]),
    );

    return references.map((key) => {
      const globalVariable = globalsByKey.get(key);
      const reference: NonNullable<
        DesktopRunbookContext["globalReferences"]
      >[number] = {
        key,
      };
      if (globalVariable?.secure === true) {
        reference.secure = true;
      }
      if (
        globalVariable?.description !== undefined &&
        globalVariable.description.length > 0
      ) {
        reference.description = globalVariable.description;
      }
      return reference;
    });
  }

  private async buildExportGlobals(
    runbooks: Array<{
      actions: Array<{
        type: RunbookActionType;
        title: string;
        command?: string;
        prompt?: string;
        url?: string;
        body?: string;
        query?: string;
        headers?: RunbookHttpHeader[];
      }>;
    }>,
  ): Promise<DesktopRunbookExportArtifactV1["globals"]> {
    const referencedKeys = new Set<string>();

    for (const runbook of runbooks) {
      for (const key of collectRunbookGlobalReferences(runbook)) {
        referencedKeys.add(key);
      }
    }

    if (referencedKeys.size === 0) {
      return undefined;
    }

    const globals = await this.globalVariablesService.list();
    return globals
      .filter((globalVariable) => referencedKeys.has(globalVariable.key))
      .map((globalVariable) => {
        if (globalVariable.secure === true) {
          return {
            key: globalVariable.key,
            description: globalVariable.description,
            secure: true,
            redacted: true,
          };
        }

        return {
          key: globalVariable.key,
          value: globalVariable.value,
          description: globalVariable.description,
          secure: false,
        };
      });
  }

  private async importGlobalsFromArtifact(
    globals: NonNullable<DesktopRunbookExportArtifactV1["globals"]>,
    options?: {
      dryRun?: boolean;
    },
  ): Promise<string[]> {
    const warnings: string[] = [];
    const existingGlobals = await this.globalVariablesService.list();
    const existingKeys = new Set(
      existingGlobals.map((globalVariable) => globalVariable.key),
    );

    for (const globalVariable of globals) {
      if (existingKeys.has(globalVariable.key)) {
        continue;
      }

      if (options?.dryRun === true) {
        existingKeys.add(globalVariable.key);
        if (globalVariable.secure === true && globalVariable.redacted === true) {
          warnings.push(
            `Would import secure global "${globalVariable.key}" without a value. Re-enter the secret before running dependent runbooks.`,
          );
        }
        continue;
      }

      const createPayload: Parameters<
        DesktopRunbookStoreGlobalVariablesService["create"]
      >[0] = {
        key: globalVariable.key,
        description: globalVariable.description,
        secure: globalVariable.secure,
      };
      if (
        globalVariable.secure !== true &&
        typeof globalVariable.value === "string"
      ) {
        createPayload.value = globalVariable.value;
      }

      await this.globalVariablesService.create({
        ...createPayload,
      });
      existingKeys.add(globalVariable.key);

      if (globalVariable.secure === true && globalVariable.redacted === true) {
        warnings.push(
          `Imported secure global "${globalVariable.key}" without a value. Re-enter the secret before running dependent runbooks.`,
        );
      }
    }

    return warnings;
  }
}
