import { jsonInputObjectSchema, jsonObjectSchema, type JsonInputObject, type JsonInputValue, type JsonObject, type JsonValue } from "../../shared/json";
import {
  assertSupportedConnectorContractVersion,
  buildConnectorInputSchema,
  hasConnectorCredentials,
  toConnectorDescriptor,
  validateConnectorConnectionConfig,
  validateConnectorResourceState,
} from "@bitsentry/connector-sdk";
import type { ConnectorConnection, DesktopConnectorConnectionInput } from "./connector-connections";
import { z } from "zod";

import type {
  DesktopCodeConnector,
  DesktopCodeConnectorAction,
  DesktopConnectorExecutionRequest,
  DesktopConnectorExecutionResult,
  DesktopConnectorOperationContext,
  DesktopConnectorFieldDefinition,
  DesktopConnectorDescriptor,
  DesktopConnectorPersistedDataSourceSetup,
  DesktopConnectorDataSourceRecord,
  DesktopCodeConnectorDataSource,
  DesktopConnectorInstallFromArtifactRequest,
  DesktopConnectorInstallFromArtifactResult,
  DesktopConnectorCodeHostContext,
} from "./connectors.types";
import {
  desktopConnectorPersistedDataSourceSetupSchema,
  desktopConnectorDataSourceRecordSchema,
  desktopConnectorExecutionRequestSchema,
  desktopConnectorExecutionResultSchema,
} from "./connectors.types";
import type { LoadedDesktopCodeConnector } from "./load-desktop-local-connectors";

export type DesktopConnectorLoadError = {
  entryPath: string;
  message: string;
};

/** An installed connector that could not be loaded. The id is the name of its folder. */
export type DamagedDesktopConnector = { id: string; reason: string; installedPath: string };

const MAX_TIMEOUT_MS = 2_147_483_647;

type ConnectorActionRuntime = {
  id: string;
  title: string;
  description: string;
  riskLevel: "read" | "write";
  fields: DesktopConnectorFieldDefinition[];
  referencePath?: string;
  execute(input: {
    config?: JsonObject;
    auth: JsonInputObject;
    input: JsonInputObject;
    operation?: DesktopConnectorOperationContext;
  }): Promise<DesktopConnectorExecutionResult>;
};

type ConnectorRuntime = {
  codeConnector: DesktopCodeConnector;
  descriptor: DesktopConnectorDescriptor;
  actions: Map<string, ConnectorActionRuntime>;
  dataSource?: DesktopCodeConnectorDataSource;
  host: DesktopConnectorCodeHostContext;
};

type LoadedConnectorRuntimeContext = {
  loadedConnector: LoadedDesktopCodeConnector;
  localConnectorDirectories: string[];
  reloadConnectors(): Promise<void>;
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
  connectorId: string,
  actionId: string,
  operation: DesktopConnectorOperationContext | undefined,
  run: (effectiveOperation: DesktopConnectorOperationContext | undefined) => T | Promise<T>,
): Promise<T> {
  const parentSignal = operation?.signal;
  const deadlineAt = operation?.deadlineAt;
  if (parentSignal === undefined && deadlineAt === undefined) {
    return await run(operation);
  }

  const cancelledFallback = () => createNamedError("AbortError", "Connector action was cancelled.");
  const timeoutError = () =>
    createNamedError("TimeoutError", `Connector action "${connectorId}/${actionId}" timed out.`);

  if (parentSignal?.aborted) {
    throw toAbortError(parentSignal.reason, cancelledFallback);
  }

  let remainingMs: number | undefined;
  if (deadlineAt !== undefined) {
    if (!Number.isFinite(deadlineAt)) {
      throw new Error(`Connector action "${connectorId}/${actionId}" received an invalid deadline.`);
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
          `[desktop-connector-runtime] Connector action "${connectorId}/${actionId}" resolved after deadline/cancellation.`,
        );
      }
    },
    (error: unknown) => {
      if (settledByAbort) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `[desktop-connector-runtime] Connector action "${connectorId}/${actionId}" rejected after deadline/cancellation: ${message}`,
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

function createConnectorHostContext(
  context: LoadedConnectorRuntimeContext,
): DesktopConnectorCodeHostContext {
  return {
    connectorRoot: context.loadedConnector.connectorRoot,
    entryPath: context.loadedConnector.entryPath,
    localConnectorDirectories: context.localConnectorDirectories,
    reloadConnectors: () => context.reloadConnectors(),
  };
}

const normalizedResourceEnvelopeSchema = z.object({
  resourceType: z.string(),
  stateVersion: z.number().int().positive(),
  state: z.unknown(),
}).passthrough();

function validateNormalizedResources<T>(connector: DesktopCodeConnector, data: T): T {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
  const result = data as JsonObject;
  if (!Array.isArray(result.resources)) return data;
  const resources = result.resources.map((value: unknown) => {
    const resource = normalizedResourceEnvelopeSchema.parse(value);
    return { ...resource, state: validateConnectorResourceState(connector, resource.resourceType, resource.stateVersion, resource.state) };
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
  connectorId: string,
  action: DesktopCodeConnectorAction,
  context: LoadedConnectorRuntimeContext,
): ConnectorActionRuntime {
  const inputSchema = buildConnectorInputSchema(action.fields);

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
        connectorId,
        action.id,
        request.operation,
        (effectiveOperation) =>
          action.execute({
            connectorId,
            actionId: action.id,
            auth: request.auth,
            config: request.config,
            input: validatedInput,
            host: createConnectorHostContext(context),
            operation: effectiveOperation,
          }),
      );

      if (result === null || typeof result !== "object") {
        throw new Error(`Connector action "${connectorId}/${action.id}" returned an invalid result.`);
      }
      const record = result as {
        ok?: unknown;
        status?: unknown;
        summary?: unknown;
        data?: unknown;
      };
      const contractVersion = context.loadedConnector.connector.metadata?.contractVersion ?? 1;
      let ok: boolean;
      if (typeof record.ok === "boolean") {
        if (record.ok && typeof record.status === "number" && record.status >= 400) {
          throw new Error(
            `Connector action "${connectorId}/${action.id}" returned contradictory result: ok=true with error status ${String(record.status)}.`,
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
          `Connector action "${connectorId}/${action.id}" must return an explicit boolean "ok" field (received status ${String(record.status)}). Update connector "${connectorId}" if it is outdated.`,
        );
      }

      return desktopConnectorExecutionResultSchema.parse({
        connectorId,
        actionId: action.id,
        ok,
        status: record.status,
        summary: record.summary,
        data: validateNormalizedResources(context.loadedConnector.connector, record.data),
      });
    },
  };
}

function createConnectorRuntime(
  loadedConnector: LoadedDesktopCodeConnector,
  context: Omit<LoadedConnectorRuntimeContext, "loadedConnector">,
): ConnectorRuntime {
  const connector: DesktopCodeConnector = {
    ...loadedConnector.connector,
    referenceRepositoryPath: loadedConnector.referenceRepositoryPath,
  };
  const descriptor = toConnectorDescriptor(connector);
  assertSupportedConnectorContractVersion(descriptor);
  const runtimeContext = {
    ...context,
    loadedConnector: {
      ...loadedConnector,
      connector,
    },
  };
  const actions = connector.actions.map((action) =>
    createActionRuntime(connector.id, action, runtimeContext),
  );

  return {
    codeConnector: connector,
    descriptor,
    actions: new Map(actions.map((action) => [action.id, action])),
    dataSource: connector.dataSource,
    host: createConnectorHostContext(runtimeContext),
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
): DesktopConnectorPersistedDataSourceSetup {
  return {
    configuration: { ...setupValues },
  };
}

function defaultBuildErrorSourceAuth(
  source: DesktopConnectorDataSourceRecord,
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
  persistedSetup: DesktopConnectorPersistedDataSourceSetup,
): JsonInputObject {
  return defaultBuildErrorSourceAuth({
    sourceType: "connector",
    accessTokenRef: persistedSetup.accessTokenRef,
    refreshTokenRef: persistedSetup.refreshTokenRef,
    expiresAt: persistedSetup.expiresAt,
    grantedScopes: persistedSetup.grantedScopes,
    configuration: persistedSetup.configuration,
  });
}

export class DesktopConnectorRegistry {
  private readonly connectors = new Map<string, ConnectorRuntime>();

  constructor(
    localConnectors: LoadedDesktopCodeConnector[] = [],
    context: Omit<LoadedConnectorRuntimeContext, "loadedConnector"> = {
      localConnectorDirectories: [],
      reloadConnectors() {
        return Promise.resolve();
      },
    },
    onError?: (error: DesktopConnectorLoadError) => void,
  ) {
    for (const connector of localConnectors) {
      try {
        this.register(createConnectorRuntime(connector, context));
      } catch (error) {
        if (onError === undefined) {
          throw error;
        }
        onError({
          entryPath: connector.entryPath,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  register(connector: ConnectorRuntime): void {
    this.connectors.set(connector.descriptor.id, connector);
  }

  list(): DesktopConnectorDescriptor[] {
    return Array.from(this.connectors.values(), (connector) => connector.descriptor);
  }

  get(connectorId: string): DesktopConnectorDescriptor | null {
    return this.connectors.get(connectorId)?.descriptor ?? null;
  }

  validateConnectionConfig(connectorId: string, version: number, value: unknown): JsonObject {
    return jsonObjectSchema.parse(
      validateConnectorConnectionConfig(this.connectors.get(connectorId)?.codeConnector, version, value),
    );
  }

  getAction(connectorId: string, actionId: string): ConnectorActionRuntime | null {
    return this.connectors.get(connectorId)?.actions.get(actionId) ?? null;
  }

  getErrorSource(connectorId: string): DesktopCodeConnectorDataSource | null {
    return this.connectors.get(connectorId)?.dataSource ?? null;
  }

  getConnectorHost(connectorId: string): DesktopConnectorCodeHostContext | null {
    return this.connectors.get(connectorId)?.host ?? null;
  }
}

export interface DesktopConnectorExecutionPolicy {
  requiredRiskLevel?: "read" | "write";
  /** A stored-connection run must use this exact target and revision, or it is refused. */
  expectedConnection?: { target: string; revision?: string };
}

export class DesktopConnectorRuntimeService {
  async refreshConnectorResource(_input: import("./connector-resources").LinkedResourceInput): Promise<import("./connector-resources").ConnectorResource> { throw new Error("Resource refresh is unavailable."); }

  refreshConnectorResources(threadId: string) { return this.getConnectorResources().list(threadId); }
  getConnectorResources(): import("./connector-resources").ConnectorResourceStore { throw new Error("Resource storage is unavailable."); }

  getConnectorOperations(): import("./connector-operations").ConnectorOperationService { throw new Error("Write approvals are unavailable in this runtime."); }
  getCustomerReports(): import("./customer-reports").CustomerReportStore { throw new Error("Customer reports are unavailable in this runtime."); }
  getCustomerReportIntake(): import("./customer-report-intake-service").CustomerReportIntakeService { throw new Error("Customer reports are unavailable in this runtime."); }

  constructor(protected registry = new DesktopConnectorRegistry()) {}

  async listConnectorConnections(): Promise<ConnectorConnection[]> { return []; }

  async saveConnectorConnection(_input: DesktopConnectorConnectionInput): Promise<void> {
    throw new Error("Connection storage is not available in this runtime.");
  }

  async removeConnectorConnection(_id: string): Promise<void> {
    throw new Error("Connection storage is not available in this runtime.");
  }

  async executeConnectorAction(_request: { connectionId: string; actionId: string; input: JsonInputObject }, _operation?: DesktopConnectorOperationContext, _policy?: DesktopConnectorExecutionPolicy): Promise<DesktopConnectorExecutionResult> {
    throw new Error("Connection execution is not available in this runtime.");
  }

  listConnectors(): DesktopConnectorDescriptor[] {
    return this.registry.list();
  }

  getConnectorLoadErrors(): DesktopConnectorLoadError[] {
    return [];
  }

  getDamagedConnectors(): DamagedDesktopConnector[] {
    return [];
  }

  async removeDamagedConnector(id: string): Promise<void> {
    throw new Error(`Connector "${id}" is not damaged.`);
  }

  getConnector(connectorId: string): DesktopConnectorDescriptor | null {
    return this.registry.get(connectorId);
  }

  private requireConnectorHost(connectorId: string): DesktopConnectorCodeHostContext {
    const host = this.registry.getConnectorHost(connectorId);
    if (host === null) throw new Error(`Unknown connector: ${connectorId}`);
    return host;
  }

  async resolveErrorSourceSetup(input: {
    connectorId: string;
    setupValues: JsonInputObject;
  }): Promise<DesktopConnectorPersistedDataSourceSetup> {
    const errorSource = this.registry.getErrorSource(input.connectorId);
    let resolved: DesktopConnectorPersistedDataSourceSetup;
    if (errorSource?.resolveSetup === undefined) {
      resolved = defaultResolveErrorSourceSetup(input.setupValues);
    } else {
      resolved = await errorSource.resolveSetup({
        connectorId: input.connectorId,
        setupValues: input.setupValues,
        host: this.requireConnectorHost(input.connectorId),
      });
    }
    return desktopConnectorPersistedDataSourceSetupSchema.parse(resolved);
  }

  async buildErrorSourceAuth(input: {
    connectorId: string;
    source: DesktopConnectorDataSourceRecord;
  }): Promise<JsonInputObject> {
    const source = desktopConnectorDataSourceRecordSchema.parse(input.source);
    const errorSource = this.registry.getErrorSource(input.connectorId);
    if (errorSource?.buildAuth === undefined) {
      return jsonInputObjectSchema.parse(defaultBuildErrorSourceAuth(source));
    }
    return jsonInputObjectSchema.parse(await errorSource.buildAuth({
      connectorId: input.connectorId,
      source,
      host: this.requireConnectorHost(input.connectorId),
    }));
  }

  async buildErrorSourceProbeAuth(input: {
    connectorId: string;
    persistedSetup: DesktopConnectorPersistedDataSourceSetup;
  }): Promise<JsonInputObject> {
    const persistedSetup = desktopConnectorPersistedDataSourceSetupSchema.parse(
      input.persistedSetup,
    );
    const errorSource = this.registry.getErrorSource(input.connectorId);
    if (errorSource?.buildProbeAuth === undefined) {
      return jsonInputObjectSchema.parse(defaultBuildErrorSourceProbeAuth(persistedSetup));
    }
    return jsonInputObjectSchema.parse(await errorSource.buildProbeAuth({
      connectorId: input.connectorId,
      persistedSetup,
      host: this.requireConnectorHost(input.connectorId),
    }));
  }

  getErrorSourceProbeProjectIdentity(connectorId: string): "id" | "slug" {
    return this.registry.getErrorSource(connectorId)?.probeProjectIdentity ?? "id";
  }

  installFromArtifact(
    _request: DesktopConnectorInstallFromArtifactRequest,
  ): Promise<DesktopConnectorInstallFromArtifactResult> {
    return Promise.reject(
      new Error("Connector installation is not available in this runtime."),
    );
  }

  async executeAction(
    input: DesktopConnectorExecutionRequest,
    operation?: DesktopConnectorOperationContext,
    policy?: DesktopConnectorExecutionPolicy,
  ): Promise<DesktopConnectorExecutionResult> {
    const parsedRequest = desktopConnectorExecutionRequestSchema.parse(input);
    const auth = jsonInputObjectSchema.parse(parsedRequest.auth);
    const connector = this.registry.get(parsedRequest.connectorId);
    if (connector === null) {
      throw new Error(`Unknown connector: ${parsedRequest.connectorId}`);
    }

    const action = this.registry.getAction(parsedRequest.connectorId, parsedRequest.actionId);
    if (action === null) {
      throw new Error(
        `Unknown action "${parsedRequest.actionId}" for connector "${parsedRequest.connectorId}"`,
      );
    }
    // Checked on the instance that executes, so a registry reload cannot swap in a different risk level.
    if (policy?.requiredRiskLevel !== undefined && action.riskLevel !== policy.requiredRiskLevel) {
      throw new Error(
        `Action "${parsedRequest.actionId}" for connector "${parsedRequest.connectorId}" is not a ${policy.requiredRiskLevel} action.`,
      );
    }

    for (const field of connector.auth.fields) {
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

    if (!hasConnectorCredentials(connector, auth)) throw new Error("Connection credentials are incomplete.");
    let config: JsonObject | undefined;
    if (parsedRequest.connectionConfig !== undefined) {
      config = this.registry.validateConnectionConfig(
        parsedRequest.connectorId,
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
