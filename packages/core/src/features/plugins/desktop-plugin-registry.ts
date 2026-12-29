import { jsonInputObjectSchema, jsonObjectSchema, type JsonInputObject, type JsonInputValue, type JsonObject, type JsonValue } from "../../shared/json";
import {
  assertSupportedPluginContractVersion,
  buildPluginInputSchema,
  hasPluginCredentials,
  toPluginDescriptor,
  validatePluginConnectionConfig,
  validatePluginResourceState,
} from "@bitsentry/plugin-sdk";
import type { IntegrationConnection, DesktopIntegrationConnectionInput } from "./integration-connections";
import { z } from "zod";

import type {
  DesktopCodePlugin,
  DesktopCodePluginAction,
  DesktopPluginExecutionRequest,
  DesktopPluginExecutionResult,
  DesktopPluginOperationContext,
  DesktopPluginFieldDefinition,
  DesktopPluginDescriptor,
  DesktopPluginPersistedDataSourceSetup,
  DesktopPluginDataSourceRecord,
  DesktopCodePluginDataSource,
  DesktopPluginInstallFromArtifactRequest,
  DesktopPluginInstallFromArtifactResult,
  DesktopPluginCodeHostContext,
} from "./plugins.types";
import {
  desktopPluginPersistedDataSourceSetupSchema,
  desktopPluginDataSourceRecordSchema,
  desktopPluginExecutionRequestSchema,
  desktopPluginExecutionResultSchema,
} from "./plugins.types";
import type { LoadedDesktopCodePlugin } from "./load-desktop-local-plugins";

export type DesktopPluginLoadError = {
  entryPath: string;
  message: string;
};

/** An installed plugin that could not be loaded. The id is the name of its folder. */
export type DamagedDesktopPlugin = { id: string; reason: string; installedPath: string };

const MAX_TIMEOUT_MS = 2_147_483_647;

type PluginActionRuntime = {
  id: string;
  title: string;
  description: string;
  riskLevel: "read" | "write";
  fields: DesktopPluginFieldDefinition[];
  referencePath?: string;
  execute(input: {
    config?: JsonObject;
    auth: JsonInputObject;
    input: JsonInputObject;
    operation?: DesktopPluginOperationContext;
  }): Promise<DesktopPluginExecutionResult>;
};

type PluginRuntime = {
  codePlugin: DesktopCodePlugin;
  descriptor: DesktopPluginDescriptor;
  actions: Map<string, PluginActionRuntime>;
  dataSource?: DesktopCodePluginDataSource;
  host: DesktopPluginCodeHostContext;
};

type LoadedPluginRuntimeContext = {
  loadedPlugin: LoadedDesktopCodePlugin;
  localPluginDirectories: string[];
  reloadPlugins(): Promise<void>;
};

function createNamedError(name: "AbortError" | "TimeoutError", message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function toAbortError(reason: unknown, fallback: () => Error): Error {
  if (reason instanceof Error) {
    return reason;
  }
  if (typeof reason === "string" && reason.trim().length > 0) {
    return createNamedError("AbortError", reason);
  }
  return fallback();
}

async function runWithOperationDeadline<T>(
  pluginId: string,
  actionId: string,
  operation: DesktopPluginOperationContext | undefined,
  run: (effectiveOperation: DesktopPluginOperationContext | undefined) => T | Promise<T>,
): Promise<T> {
  const parentSignal = operation?.signal;
  const deadlineAt = operation?.deadlineAt;
  if (parentSignal === undefined && deadlineAt === undefined) {
    return await run(operation);
  }

  const cancelledFallback = () => createNamedError("AbortError", "Connector action was cancelled.");
  const timeoutError = () =>
    createNamedError("TimeoutError", `Connector action "${pluginId}/${actionId}" timed out.`);

  if (parentSignal?.aborted) {
    throw toAbortError(parentSignal.reason, cancelledFallback);
  }

  let remainingMs: number | undefined;
  if (deadlineAt !== undefined) {
    if (!Number.isFinite(deadlineAt)) {
      throw new Error(`Connector action "${pluginId}/${actionId}" received an invalid deadline.`);
    }
    remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw timeoutError();
    }
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settledByAbort = false;

  const onParentAbort = () => {
    controller.abort(toAbortError(parentSignal?.reason, cancelledFallback));
  };
  if (parentSignal !== undefined) {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  if (remainingMs !== undefined) {
    timer = setTimeout(() => {
      controller.abort(timeoutError());
    }, Math.min(remainingMs, MAX_TIMEOUT_MS));
  }

  let onControllerAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onControllerAbort = () => {
      settledByAbort = true;
      reject(toAbortError(controller.signal.reason, cancelledFallback));
    };
    controller.signal.addEventListener("abort", onControllerAbort, { once: true });
  });

  const executionPromise = Promise.resolve().then(() =>
    run({ ...operation, signal: controller.signal }),
  );
  executionPromise.then(
    () => {
      if (settledByAbort) {
        console.warn(
          `[desktop-plugin-runtime] Connector action "${pluginId}/${actionId}" resolved after deadline/cancellation.`,
        );
      }
    },
    (error: unknown) => {
      if (settledByAbort) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `[desktop-plugin-runtime] Connector action "${pluginId}/${actionId}" rejected after deadline/cancellation: ${message}`,
        );
      }
    },
  );

  try {
    return await Promise.race([executionPromise, abortPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (parentSignal !== undefined) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
    if (onControllerAbort !== undefined) {
      controller.signal.removeEventListener("abort", onControllerAbort);
    }
  }
}

function createPluginHostContext(
  context: LoadedPluginRuntimeContext,
): DesktopPluginCodeHostContext {
  return {
    pluginRoot: context.loadedPlugin.pluginRoot,
    entryPath: context.loadedPlugin.entryPath,
    localPluginDirectories: context.localPluginDirectories,
    reloadPlugins: () => context.reloadPlugins(),
  };
}

const normalizedResourceEnvelopeSchema = z.object({
  resourceType: z.string(),
  stateVersion: z.number().int().positive(),
  state: z.unknown(),
}).passthrough();

function validateNormalizedResources<T>(plugin: DesktopCodePlugin, data: T): T {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
  const result = data as JsonObject;
  if (!Array.isArray(result.resources)) return data;
  const resources = result.resources.map((value: unknown) => {
    const resource = normalizedResourceEnvelopeSchema.parse(value);
    return { ...resource, state: validatePluginResourceState(plugin, resource.resourceType, resource.stateVersion, resource.state) };
  });
  return { ...result, resources } as T;
}

function stripUndefinedValue(value: JsonInputValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(stripUndefinedValue);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return stripUndefinedObject(value);
}

function stripUndefinedObject(value: JsonInputObject): JsonObject {
  const normalized: JsonObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) {
      continue;
    }
    Object.defineProperty(normalized, key, {
      value: stripUndefinedValue(entry),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return normalized;
}

function createActionRuntime(
  pluginId: string,
  action: DesktopCodePluginAction,
  context: LoadedPluginRuntimeContext,
): PluginActionRuntime {
  const inputSchema = buildPluginInputSchema(action.fields);

  return {
    id: action.id,
    title: action.title,
    description: action.description,
    riskLevel: action.riskLevel,
    fields: action.fields,
    referencePath: action.referencePath,
    async execute(request) {
      const sanitizedInput = stripUndefinedObject(jsonInputObjectSchema.parse(request.input));
      const validatedInput = jsonInputObjectSchema.parse(inputSchema.parse(sanitizedInput));
      const result: unknown = await runWithOperationDeadline(
        pluginId,
        action.id,
        request.operation,
        (effectiveOperation) =>
          action.execute({
            pluginId,
            actionId: action.id,
            auth: request.auth,
            config: request.config,
            input: validatedInput,
            host: createPluginHostContext(context),
            operation: effectiveOperation,
          }),
      );

      if (result === null || typeof result !== "object") {
        throw new Error(`Connector action "${pluginId}/${action.id}" returned an invalid result.`);
      }
      const record = result as {
        ok?: unknown;
        status?: unknown;
        summary?: unknown;
        data?: unknown;
      };
      const contractVersion = context.loadedPlugin.plugin.metadata?.contractVersion ?? 1;
      let ok: boolean;
      if (typeof record.ok === "boolean") {
        if (record.ok && typeof record.status === "number" && record.status >= 400) {
          throw new Error(
            `Connector action "${pluginId}/${action.id}" returned contradictory result: ok=true with error status ${String(record.status)}.`,
          );
        }
        ok = record.ok;
      } else if (
        record.ok === undefined &&
        contractVersion < 2 &&
        typeof record.status === "number" &&
        Number.isInteger(record.status) &&
        record.status >= 0
      ) {
        ok = record.status >= 200 && record.status < 400;
      } else {
        throw new Error(
          `Connector action "${pluginId}/${action.id}" must return an explicit boolean "ok" field (received status ${String(record.status)}). Update connector "${pluginId}" if it is outdated.`,
        );
      }

      return desktopPluginExecutionResultSchema.parse({
        pluginId,
        actionId: action.id,
        ok,
        status: record.status,
        summary: record.summary,
        data: validateNormalizedResources(context.loadedPlugin.plugin, record.data),
      });
    },
  };
}

function createPluginRuntime(
  loadedPlugin: LoadedDesktopCodePlugin,
  context: Omit<LoadedPluginRuntimeContext, "loadedPlugin">,
): PluginRuntime {
  const plugin: DesktopCodePlugin = {
    ...loadedPlugin.plugin,
    referenceRepositoryPath: loadedPlugin.referenceRepositoryPath,
  };
  const descriptor = toPluginDescriptor(plugin);
  assertSupportedPluginContractVersion(descriptor);
  const runtimeContext = {
    ...context,
    loadedPlugin: {
      ...loadedPlugin,
      plugin,
    },
  };
  const actions = plugin.actions.map((action) =>
    createActionRuntime(plugin.id, action, runtimeContext),
  );

  return {
    codePlugin: plugin,
    descriptor,
    actions: new Map(actions.map((action) => [action.id, action])),
    dataSource: plugin.dataSource,
    host: createPluginHostContext(runtimeContext),
  };
}

function normalizeOptionalRecord(value: unknown): JsonInputObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return value as JsonInputObject;
}

function defaultResolveErrorSourceSetup(
  setupValues: JsonInputObject,
): DesktopPluginPersistedDataSourceSetup {
  return {
    configuration: { ...setupValues },
  };
}

function defaultBuildErrorSourceAuth(
  source: DesktopPluginDataSourceRecord,
) {
  const auth = {
    ...normalizeOptionalRecord(source.configuration),
  };
  const accessToken = source.accessTokenRef?.trim();
  if (accessToken !== undefined && accessToken.length > 0) {
    auth.accessToken = accessToken;
  }
  const refreshToken = source.refreshTokenRef?.trim();
  if (refreshToken !== undefined && refreshToken.length > 0) {
    auth.refreshToken = refreshToken;
  }
  if (source.expiresAt !== null && source.expiresAt !== undefined) {
    auth.expiresAt = source.expiresAt;
  }
  if (source.grantedScopes !== undefined && source.grantedScopes.length > 0) {
    auth.grantedScopes = source.grantedScopes;
  }

  return auth;
}

function defaultBuildErrorSourceProbeAuth(
  persistedSetup: DesktopPluginPersistedDataSourceSetup,
): JsonInputObject {
  return defaultBuildErrorSourceAuth({
    sourceType: "plugin",
    accessTokenRef: persistedSetup.accessTokenRef,
    refreshTokenRef: persistedSetup.refreshTokenRef,
    expiresAt: persistedSetup.expiresAt,
    grantedScopes: persistedSetup.grantedScopes,
    configuration: persistedSetup.configuration,
  });
}

export class DesktopPluginRegistry {
  private readonly plugins = new Map<string, PluginRuntime>();

  constructor(
    localPlugins: LoadedDesktopCodePlugin[] = [],
    context: Omit<LoadedPluginRuntimeContext, "loadedPlugin"> = {
      localPluginDirectories: [],
      reloadPlugins() {
        return Promise.resolve();
      },
    },
    onError?: (error: DesktopPluginLoadError) => void,
  ) {
    for (const plugin of localPlugins) {
      try {
        this.register(createPluginRuntime(plugin, context));
      } catch (error) {
        if (onError === undefined) {
          throw error;
        }
        onError({
          entryPath: plugin.entryPath,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  register(plugin: PluginRuntime): void {
    this.plugins.set(plugin.descriptor.id, plugin);
  }

  list(): DesktopPluginDescriptor[] {
    return Array.from(this.plugins.values(), (plugin) => plugin.descriptor);
  }

  get(pluginId: string): DesktopPluginDescriptor | null {
    return this.plugins.get(pluginId)?.descriptor ?? null;
  }

  validateConnectionConfig(pluginId: string, version: number, value: unknown): JsonObject {
    return jsonObjectSchema.parse(
      validatePluginConnectionConfig(this.plugins.get(pluginId)?.codePlugin, version, value),
    );
  }

  getAction(pluginId: string, actionId: string): PluginActionRuntime | null {
    return this.plugins.get(pluginId)?.actions.get(actionId) ?? null;
  }

  getErrorSource(pluginId: string): DesktopCodePluginDataSource | null {
    return this.plugins.get(pluginId)?.dataSource ?? null;
  }

  getPluginHost(pluginId: string): DesktopPluginCodeHostContext | null {
    return this.plugins.get(pluginId)?.host ?? null;
  }
}

export interface DesktopPluginExecutionPolicy {
  requiredRiskLevel?: "read" | "write";
  /** A stored-connection run must use this exact target and revision, or it is refused. */
  expectedConnection?: { target: string; revision?: string };
}

export class DesktopPluginRuntimeService {
  async refreshIntegrationResource(_input: import("./integration-resources").LinkedResourceInput): Promise<import("./integration-resources").IntegrationResource> { throw new Error("Resource refresh is unavailable."); }

  refreshIntegrationResources(threadId: string) { return this.getIntegrationResources().list(threadId); }
  getIntegrationResources(): import("./integration-resources").IntegrationResourceStore { throw new Error("Resource storage is unavailable."); }

  getIntegrationOperations(): import("./integration-operations").IntegrationOperationService { throw new Error("Write approvals are unavailable in this runtime."); }
  getCustomerReports(): import("./customer-reports").CustomerReportStore { throw new Error("Customer reports are unavailable in this runtime."); }
  getCustomerReportIntake(): import("./customer-report-intake-service").CustomerReportIntakeService { throw new Error("Customer reports are unavailable in this runtime."); }

  constructor(protected registry = new DesktopPluginRegistry()) {}

  async listIntegrationConnections(): Promise<IntegrationConnection[]> { return []; }

  async saveIntegrationConnection(_input: DesktopIntegrationConnectionInput): Promise<void> {
    throw new Error("Connection storage is not available in this runtime.");
  }

  async removeIntegrationConnection(_id: string): Promise<void> {
    throw new Error("Connection storage is not available in this runtime.");
  }

  async executeIntegrationAction(_request: { connectionId: string; actionId: string; input: JsonInputObject }, _operation?: DesktopPluginOperationContext, _policy?: DesktopPluginExecutionPolicy): Promise<DesktopPluginExecutionResult> {
    throw new Error("Connection execution is not available in this runtime.");
  }

  listPlugins(): DesktopPluginDescriptor[] {
    return this.registry.list();
  }

  getPluginLoadErrors(): DesktopPluginLoadError[] {
    return [];
  }

  getDamagedPlugins(): DamagedDesktopPlugin[] {
    return [];
  }

  async removeDamagedPlugin(id: string): Promise<void> {
    throw new Error(`Connector "${id}" is not damaged.`);
  }

  getPlugin(pluginId: string): DesktopPluginDescriptor | null {
    return this.registry.get(pluginId);
  }

  private requirePluginHost(pluginId: string): DesktopPluginCodeHostContext {
    const host = this.registry.getPluginHost(pluginId);
    if (host === null) throw new Error(`Unknown connector: ${pluginId}`);
    return host;
  }

  async resolveErrorSourceSetup(input: {
    pluginId: string;
    setupValues: JsonInputObject;
  }): Promise<DesktopPluginPersistedDataSourceSetup> {
    const errorSource = this.registry.getErrorSource(input.pluginId);
    let resolved: DesktopPluginPersistedDataSourceSetup;
    if (errorSource?.resolveSetup === undefined) {
      resolved = defaultResolveErrorSourceSetup(input.setupValues);
    } else {
      resolved = await errorSource.resolveSetup({
        pluginId: input.pluginId,
        setupValues: input.setupValues,
        host: this.requirePluginHost(input.pluginId),
      });
    }
    return desktopPluginPersistedDataSourceSetupSchema.parse(resolved);
  }

  async buildErrorSourceAuth(input: {
    pluginId: string;
    source: DesktopPluginDataSourceRecord;
  }): Promise<JsonInputObject> {
    const source = desktopPluginDataSourceRecordSchema.parse(input.source);
    const errorSource = this.registry.getErrorSource(input.pluginId);
    if (errorSource?.buildAuth === undefined) {
      return jsonInputObjectSchema.parse(defaultBuildErrorSourceAuth(source));
    }
    return jsonInputObjectSchema.parse(await errorSource.buildAuth({
      pluginId: input.pluginId,
      source,
      host: this.requirePluginHost(input.pluginId),
    }));
  }

  async buildErrorSourceProbeAuth(input: {
    pluginId: string;
    persistedSetup: DesktopPluginPersistedDataSourceSetup;
  }): Promise<JsonInputObject> {
    const persistedSetup = desktopPluginPersistedDataSourceSetupSchema.parse(
      input.persistedSetup,
    );
    const errorSource = this.registry.getErrorSource(input.pluginId);
    if (errorSource?.buildProbeAuth === undefined) {
      return jsonInputObjectSchema.parse(defaultBuildErrorSourceProbeAuth(persistedSetup));
    }
    return jsonInputObjectSchema.parse(await errorSource.buildProbeAuth({
      pluginId: input.pluginId,
      persistedSetup,
      host: this.requirePluginHost(input.pluginId),
    }));
  }

  getErrorSourceProbeProjectIdentity(pluginId: string): "id" | "slug" {
    return this.registry.getErrorSource(pluginId)?.probeProjectIdentity ?? "id";
  }

  installFromArtifact(
    _request: DesktopPluginInstallFromArtifactRequest,
  ): Promise<DesktopPluginInstallFromArtifactResult> {
    return Promise.reject(
      new Error("Connector installation is not available in this runtime."),
    );
  }

  async executeAction(
    input: DesktopPluginExecutionRequest,
    operation?: DesktopPluginOperationContext,
    policy?: DesktopPluginExecutionPolicy,
  ): Promise<DesktopPluginExecutionResult> {
    const parsedRequest = desktopPluginExecutionRequestSchema.parse(input);
    const auth = jsonInputObjectSchema.parse(parsedRequest.auth);
    const plugin = this.registry.get(parsedRequest.pluginId);
    if (plugin === null) {
      throw new Error(`Unknown connector: ${parsedRequest.pluginId}`);
    }

    const action = this.registry.getAction(parsedRequest.pluginId, parsedRequest.actionId);
    if (action === null) {
      throw new Error(
        `Unknown action "${parsedRequest.actionId}" for connector "${parsedRequest.pluginId}"`,
      );
    }
    // Checked on the instance that executes, so a registry reload cannot swap in a different risk level.
    if (policy?.requiredRiskLevel !== undefined && action.riskLevel !== policy.requiredRiskLevel) {
      throw new Error(
        `Action "${parsedRequest.actionId}" for connector "${parsedRequest.pluginId}" is not a ${policy.requiredRiskLevel} action.`,
      );
    }

    for (const field of plugin.auth.fields) {
      if (!field.required) continue;
      const value = auth[field.key];
      let normalizedValue = "";
      if (typeof value === "string") {
        normalizedValue = value.trim();
      } else if (value !== undefined && value !== null) {
        normalizedValue = JSON.stringify(value);
      }
      if (normalizedValue.length === 0) {
        throw new Error(`Missing required auth field: ${field.key}`);
      }
    }

    if (!hasPluginCredentials(plugin, auth)) throw new Error("Connection credentials are incomplete.");
    let config: JsonObject | undefined;
    if (parsedRequest.connectionConfig !== undefined) {
      config = this.registry.validateConnectionConfig(
        parsedRequest.pluginId,
        parsedRequest.connectionConfig.version,
        parsedRequest.connectionConfig.value,
      );
    }
    return action.execute({
      config,
      auth,
      input: parsedRequest.input as JsonInputObject,
      operation,
    });
  }
}
