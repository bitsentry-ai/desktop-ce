import { jsonInputObjectSchema, jsonInputValueSchema, jsonObjectSchema, jsonValueSchema, type JsonInputObject, type JsonObject, type JsonInputValue } from "../../shared/json";
import { hasPluginCredentials, validatePluginConnectionConfig, validatePluginResourceState } from "@bitsentry/plugin-sdk";
import type { IntegrationConnection, DesktopIntegrationConnectionInput } from "./integration-connections";
import { z, type ZodType } from "zod";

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
  desktopPluginDescriptorSchema,
} from "./plugins.types";
import type { LoadedDesktopCodePlugin } from "./load-desktop-local-plugins";

type PluginActionRuntime = {
  id: string;
  title: string;
  description: string;
  riskLevel: "read" | "write";
  fields: DesktopPluginFieldDefinition[];
  referencePath?: string;
  inputSchema: ZodType<JsonInputObject>;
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

export function buildPluginInputSchema(
  fields: DesktopPluginFieldDefinition[],
): ZodType<JsonInputObject> {
  const shape: Record<string, z.ZodType<JsonInputValue | undefined>> = {};

  for (const field of fields) {
    let schema: z.ZodType<JsonInputValue | undefined>;
    switch (field.type) {
      case "number":
        schema = z.number();
        break;
      case "boolean":
        schema = z.boolean();
        break;
      case "json":
        schema = jsonInputValueSchema;
        break;
      case "string_array":
        schema = z.array(z.string());
        break;
      default:
        schema = z.string();
        break;
    }

    if (field.type === "string" && field.enumValues !== undefined) {
      const enumValues = field.enumValues;
      schema = z.enum(enumValues, {
        error: () => `${field.label} must be one of: ${enumValues.join(", ")}.`,
      });
    }

    if (field.defaultValue !== undefined) {
      schema = schema.default(jsonValueSchema.parse(field.defaultValue));
    } else if (!field.required) {
      schema = schema.optional();
    }

    shape[field.key] = schema;
  }

  return z.looseObject(shape);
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

function validateNormalizedResources<T>(plugin: DesktopCodePlugin, data: T): T {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
  const result = data as JsonObject;
  if (!Array.isArray(result.resources)) return data;
  const resources = result.resources.map((value: unknown) => {
    const resource = z.object({ resourceType: z.string(), stateVersion: z.number().int().positive(), state: z.unknown() }).passthrough().parse(value);
    return { ...resource, state: validatePluginResourceState(plugin, resource.resourceType, resource.stateVersion, resource.state) };
  });
  return { ...result, resources } as T;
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
    inputSchema,
    async execute(request) {
      const validatedInput = inputSchema.parse(request.input);
      const result = await action.execute({
        pluginId,
        actionId: action.id,
        auth: request.auth,
        config: request.config,
        input: validatedInput,
        host: createPluginHostContext(context),
        operation: request.operation,
      });

      return desktopPluginExecutionResultSchema.parse({
        pluginId,
        actionId: action.id,
        ok: result.ok ?? true,
        status: result.status,
        summary: result.summary,
        data: validateNormalizedResources(context.loadedPlugin.plugin, result.data),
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
  const descriptor = desktopPluginDescriptorSchema.parse({
    id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    description: plugin.description,
    referenceRepositoryPath: plugin.referenceRepositoryPath,
    metadata: plugin.metadata,
    auth: plugin.auth,
    actions: plugin.actions.map(
      ({ execute: _execute, ...action }) => action,
    ),
  });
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
  ) {
    for (const plugin of localPlugins) {
      this.register(createPluginRuntime(plugin, context));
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
    throw new Error("Integration connection storage is not available in this runtime.");
  }

  async removeIntegrationConnection(_id: string): Promise<void> {
    throw new Error("Integration connection storage is not available in this runtime.");
  }

  async executeIntegrationAction(_request: { connectionId: string; actionId: string; input: JsonInputObject }, _operation?: DesktopPluginOperationContext, _policy?: DesktopPluginExecutionPolicy): Promise<DesktopPluginExecutionResult> {
    throw new Error("Integration connection execution is not available in this runtime.");
  }

  listPlugins(): DesktopPluginDescriptor[] {
    return this.registry.list();
  }

  getPlugin(pluginId: string): DesktopPluginDescriptor | null {
    return this.registry.get(pluginId);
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
      const host = this.registry.getPluginHost(input.pluginId);
      if (host === null) {
        throw new Error(`Unknown plugin: ${input.pluginId}`);
      }
      resolved = await errorSource.resolveSetup({
        pluginId: input.pluginId,
        setupValues: input.setupValues,
        host,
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

    const host = this.registry.getPluginHost(input.pluginId);
    if (host === null) {
      throw new Error(`Unknown plugin: ${input.pluginId}`);
    }

    return jsonInputObjectSchema.parse(await errorSource.buildAuth({
      pluginId: input.pluginId,
      source,
      host,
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

    const host = this.registry.getPluginHost(input.pluginId);
    if (host === null) {
      throw new Error(`Unknown plugin: ${input.pluginId}`);
    }

    return jsonInputObjectSchema.parse(await errorSource.buildProbeAuth({
      pluginId: input.pluginId,
      persistedSetup,
      host,
    }));
  }

  getErrorSourceProbeProjectIdentity(pluginId: string): "id" | "slug" {
    return this.registry.getErrorSource(pluginId)?.probeProjectIdentity ?? "id";
  }

  installFromArtifact(
    _request: DesktopPluginInstallFromArtifactRequest,
  ): Promise<DesktopPluginInstallFromArtifactResult> {
    return Promise.reject(
      new Error("Plugin installation is not available in this runtime."),
    );
  }

  async executeAction(
    input: DesktopPluginExecutionRequest,
    operation?: DesktopPluginOperationContext,
    policy?: DesktopPluginExecutionPolicy,
  ): Promise<DesktopPluginExecutionResult> {
    const parsedRequest = desktopPluginExecutionRequestSchema.parse(input);
    const request = {
      ...parsedRequest,
      auth: jsonInputObjectSchema.parse(parsedRequest.auth),
      input: jsonInputObjectSchema.parse(parsedRequest.input),
    };
    const plugin = this.registry.get(request.pluginId);
    if (plugin === null) {
      throw new Error(`Unknown plugin: ${request.pluginId}`);
    }

    const action = this.registry.getAction(request.pluginId, request.actionId);
    if (action === null) {
      throw new Error(
        `Unknown action "${request.actionId}" for plugin "${request.pluginId}"`,
      );
    }
    // Checked on the instance that executes, so a registry reload cannot swap in a different risk level.
    if (policy?.requiredRiskLevel !== undefined && action.riskLevel !== policy.requiredRiskLevel) {
      throw new Error(
        `Action "${request.actionId}" for plugin "${request.pluginId}" is not a ${policy.requiredRiskLevel} action.`,
      );
    }

    for (const field of plugin.auth.fields) {
      if (!field.required) continue;
      const value = request.auth[field.key];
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

    if (!hasPluginCredentials(plugin, request.auth)) throw new Error("Connection credentials are incomplete.");
    const config = request.connectionConfig === undefined ? undefined : this.registry.validateConnectionConfig(request.pluginId, request.connectionConfig.version, request.connectionConfig.value);
    return action.execute({
      config,
      auth: request.auth,
      input: request.input,
      operation,
    });
  }
}
