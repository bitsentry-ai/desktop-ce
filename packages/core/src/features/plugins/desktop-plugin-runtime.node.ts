import { jsonInputObjectSchema, jsonValueSchema, type JsonInputObject, type JsonObject, type JsonValue } from "../../shared/json";
import { getErrorMessage } from "../../shared/errors";
import { refreshLinkedIntegrationResource, type LinkedResourceInput, StoredIntegrationResources, extractIntegrationResources } from "./integration-resources";
import { IntegrationOperationService } from "./integration-operations";
import { CustomerReportIntakeService } from "./customer-report-intake-service";
import { StoredIntegrationOperations } from "./integration-operation-store";
import { type IntegrationConnectionStorage, IntegrationConnectionStore } from "./integration-connection-store";
import { applyIntegrationDestinationPolicy, describeIntegrationConnection, type DesktopIntegrationConnectionInput, type IntegrationConnection, type IntegrationConnectionInput } from "./integration-connections";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  DesktopPluginExecutionRequest,
  DesktopPluginExecutionResult,
  DesktopPluginFieldDefinition,
  DesktopPluginOperationContext,
  DesktopPluginInstallFromArtifactRequest,
  DesktopPluginInstallFromArtifactResult,
  DesktopPluginInstallResult,
} from "./plugins.types";
import {
  assertSupportedPluginContractVersion,
  desktopPluginInstallFromArtifactRequestSchema,
  desktopPluginInstallFromArtifactResultSchema,
  toPluginDescriptor,
} from "./plugins.types";
import {
  NOOP_DESKTOP_PLUGIN_STORED_AUTH_STORE,
  type DesktopPluginStoredAuthRecord,
  type DesktopPluginStoredAuthStore,
} from "./desktop-plugin-auth-store";
import { loadDesktopLocalPlugins, readPluginFile } from "./load-desktop-local-plugins";
import {
  DesktopPluginRegistry,
  DesktopPluginRuntimeService,
  type DamagedDesktopPlugin,
  type DesktopPluginExecutionPolicy,
  type DesktopPluginLoadError,
} from "./desktop-plugin-registry";

function resolvePluginInstallPath(
  installRoot: string,
  pluginId: string,
): string {
  const resolvedInstallRoot = path.resolve(installRoot);
  const installedPath = path.resolve(resolvedInstallRoot, pluginId);
  const relativePath = path.relative(resolvedInstallRoot, installedPath);
  if (
    relativePath.length === 0 ||
    relativePath.startsWith("..") ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(`Invalid code plugin id: "${pluginId}".`);
  }

  return installedPath;
}

async function installPluginFromArtifact(input: {
  artifact: Buffer;
  installRoot: string;
}): Promise<DesktopPluginInstallResult> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "bitsentry-plugin-file-"));

  try {
    const entryPath = path.join(tempRoot, "plugin.js");
    await writeFile(entryPath, input.artifact);

    const plugin = readPluginFile(entryPath);
    assertSupportedPluginContractVersion(toPluginDescriptor(plugin));

    const installedPath = resolvePluginInstallPath(input.installRoot, plugin.id);
    await rm(installedPath, { recursive: true, force: true });
    await mkdir(installedPath, { recursive: true });
    await writeFile(path.join(installedPath, "plugin.js"), input.artifact);

    return {
      pluginId: plugin.id,
      installedPath,
      extractedEntryPath: "plugin.js",
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

function defaultLocalPluginDirectories(): string[] {
  const configured = process.env.BITSENTRY_PLUGIN_DIR;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return Array.from(
      new Set(
        configured
          .split(path.delimiter)
          .map((directory) => directory.trim())
          .filter((directory) => directory.length > 0),
      ),
    );
  }

  return Array.from(
    new Set([
      path.join(process.cwd(), ".bitsentry", "plugins"),
    ]),
  );
}

export function resolveDesktopPluginDirectories(
  additionalDirectories: string[] = [],
): string[] {
  return Array.from(
    new Set([
      ...defaultLocalPluginDirectories(),
      ...additionalDirectories
        .map((directory) => directory.trim())
        .filter((directory) => directory.length > 0),
    ]),
  );
}

function parseStoredBooleanField(field: DesktopPluginFieldDefinition, rawValue: unknown, normalized: string | undefined): boolean {
  if (typeof rawValue === "boolean") return rawValue;
  if (normalized !== "true" && normalized !== "false") {
    throw new Error(`Stored auth field "${field.key}" for plugin auth must be true or false.`);
  }
  return normalized === "true";
}

function parseStoredNumberField(field: DesktopPluginFieldDefinition, rawValue: unknown, normalized: string | undefined): number {
  if (typeof rawValue === "number" && Number.isFinite(rawValue)) return rawValue;
  const numeric = Number(normalized);
  if (!Number.isFinite(numeric)) {
    throw new Error(`Stored auth field "${field.key}" for plugin auth must be a number.`);
  }
  return numeric;
}

function parseStoredStringArrayField(field: DesktopPluginFieldDefinition, rawValue: unknown): string[] {
  if (Array.isArray(rawValue)) {
    return rawValue.filter((item): item is string => typeof item === "string")
      .map((item) => item.trim()).filter((item) => item.length > 0);
  }
  if (typeof rawValue !== "string") {
    throw new Error(`Stored auth field "${field.key}" for plugin auth must be a string array.`);
  }
  return rawValue.split(/\r?\n|,/).map((item) => item.trim()).filter((item) => item.length > 0);
}

function parseStoredStringField(field: DesktopPluginFieldDefinition, rawValue: unknown): string {
  if (typeof rawValue !== "string") {
    throw new Error(`Stored auth field "${field.key}" for plugin auth must be a string.`);
  }
  if (field.enumValues !== undefined && !field.enumValues.includes(rawValue)) {
    throw new Error(`Stored auth field "${field.key}" for plugin auth must be one of: ${field.enumValues.join(", ")}.`);
  }
  return rawValue;
}

/** Converts a stored value to its field's type. Throws an error that names the field when it does not fit. */
export function parseStoredFieldValue(
  field: DesktopPluginFieldDefinition,
  rawValue: unknown,
): JsonValue {
  let normalized: string | undefined;
  if (typeof rawValue === "string") {
    normalized = rawValue.trim();
  }

  if (field.type === "boolean") return parseStoredBooleanField(field, rawValue, normalized);
  if (field.type === "number") return parseStoredNumberField(field, rawValue, normalized);

  if (field.type === "json") {
    if (typeof rawValue !== "string") {
      return jsonValueSchema.parse(rawValue);
    }

    return jsonValueSchema.parse(JSON.parse(rawValue));
  }

  if (field.type === "string_array") return parseStoredStringArrayField(field, rawValue);
  return parseStoredStringField(field, rawValue);
}

function resolveStoredAuth(
  fields: DesktopPluginFieldDefinition[],
  storedValues: DesktopPluginStoredAuthRecord,
) {
  const resolved: JsonObject = {};

  for (const field of fields) {
    const rawValue = storedValues[field.key];
    if (rawValue === undefined) {
      continue;
    }

    if (typeof rawValue === "string" && rawValue.trim().length === 0) {
      continue;
    }

    resolved[field.key] = parseStoredFieldValue(field, rawValue);
  }

  return resolved;
}

function applyFieldDefaults(
  fields: DesktopPluginFieldDefinition[],
  values: JsonInputObject,
) {
  const resolved = {
    ...values,
  };

  for (const field of fields) {
    if (resolved[field.key] !== undefined || field.defaultValue === undefined) {
      continue;
    }

    resolved[field.key] = jsonValueSchema.parse(field.defaultValue);
  }

  return resolved;
}

/** Versioned, non-secret configuration travels next to the credentials, never inside them. */
function connectionConfig(connection: IntegrationConnectionInput) {
  return connection.config === undefined ? undefined : { version: connection.configVersion ?? 0, value: connection.config };
}

/** Where a host keeps connections, linked resources and write proposals. Without one, the credential-store records are used. */
export interface DesktopIntegrationStorage {
  connections: IntegrationConnectionStorage;
  resources: import("./integration-resources").IntegrationResourceStore;
  operations: import("./integration-operations").IntegrationOperationStore;
  customerReports?: import("./customer-reports").CustomerReportStore;
  customerReportIntakes?: import("./customer-report-intake").CustomerReportIntakeStore;
}

function readAllowedBaseUrlsForPlugin(
  pluginId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const prefix = pluginId.replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase();
  const candidates = [env[`${prefix}_ALLOWED_BASE_URLS`]];
  if (pluginId === "outline") {
    candidates.push(env.OUTLINE_ALLOWED_API_BASES);
  }
  const combined = candidates
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(",");
  return combined.length > 0 ? combined : undefined;
}

class DesktopNodePluginRuntimeService extends DesktopPluginRuntimeService {
  private readonly connections: IntegrationConnectionStorage;
  private loadErrors: DesktopPluginLoadError[] = [];
  constructor(
    private readonly storedAuthStore: DesktopPluginStoredAuthStore,
    private readonly localPluginDirectories: string[],
    private readonly integrationStorage?: DesktopIntegrationStorage,
  ) {
    super(new DesktopPluginRegistry());
    this.connections = integrationStorage?.connections ?? new IntegrationConnectionStore(storedAuthStore);
    this.reloadRegistry();
  }

  private resolveInstallRoot(installRoot: string | undefined): string {
    if (installRoot !== undefined) {
      return installRoot;
    }

    const localPluginDirectory = this.localPluginDirectories[0];
    if (localPluginDirectory !== undefined) {
      return localPluginDirectory;
    }

    return path.join(process.cwd(), ".bitsentry", "plugins");
  }

  private installArtifactBytes(input: {
    artifact: Uint8Array;
    installRoot?: string;
  }): Promise<DesktopPluginInstallResult> {
    return installPluginFromArtifact({
      artifact: Buffer.from(input.artifact),
      installRoot: this.resolveInstallRoot(input.installRoot),
    });
  }

  private reloadRegistry(): void {
    const loadErrors: DesktopPluginLoadError[] = [];
    const loadedPlugins = loadDesktopLocalPlugins(this.localPluginDirectories, {
      onError: ({ entryPath, cause }) => {
        loadErrors.push({ entryPath, message: getErrorMessage(cause) });
      },
    });
    this.registry = new DesktopPluginRegistry(
      loadedPlugins,
      {
        localPluginDirectories: this.localPluginDirectories,
        reloadPlugins: () => {
          this.reloadRegistry();
          return Promise.resolve();
        },
      },
      (error) => {
        loadErrors.push(error);
        console.error(
          `[desktop-plugin-loader] Failed to register code plugin at ${error.entryPath}: ${error.message}`,
        );
      },
    );
    this.loadErrors = loadErrors;
  }

  override getPluginLoadErrors(): DesktopPluginLoadError[] {
    return [...this.loadErrors];
  }

  override getDamagedPlugins(): DamagedDesktopPlugin[] {
    const roots = new Set(this.localPluginDirectories.map((directory) => path.resolve(directory)));
    return this.loadErrors.map(({ entryPath, message }) => {
      // The plugin's own folder or file is the one directly inside the nearest plugin directory.
      let installedPath = path.resolve(entryPath);
      while (!roots.has(path.dirname(installedPath))) installedPath = path.dirname(installedPath);
      return { id: path.basename(installedPath), reason: message, installedPath };
    });
  }

  /** Deletes only the plugin's own files. Its settings, connections and logins are kept for the next install. */
  override async removeDamagedPlugin(id: string): Promise<void> {
    // The CLI writes to the same folder, so the plugin may have been repaired since the last load.
    this.reloadRegistry();
    const damaged = this.getDamagedPlugins().find((plugin) => plugin.id === id);
    if (damaged === undefined) throw new Error(`Plugin "${id}" is not damaged.`);
    await rm(damaged.installedPath, { recursive: true, force: true });
    this.reloadRegistry();
  }

  override async installFromArtifact(
    input: DesktopPluginInstallFromArtifactRequest,
  ): Promise<DesktopPluginInstallFromArtifactResult> {
    const request = desktopPluginInstallFromArtifactRequestSchema.parse(input);
    const artifact = Buffer.from(request.artifactBase64, "base64");
    if (artifact.length === 0) {
      throw new Error("Plugin artifact payload is empty.");
    }

    const installResult = await this.installArtifactBytes({
      artifact,
      installRoot: request.installRoot,
    });
    this.reloadRegistry();

    const descriptor = this.getPlugin(installResult.pluginId);
    if (descriptor === null) {
      const installedEntryPath = path.resolve(installResult.installedPath, installResult.extractedEntryPath);
      const loadError = this.loadErrors.find(
        (error) => path.resolve(error.entryPath) === installedEntryPath,
      );
      const detail = loadError === undefined ? "" : `: ${loadError.message}`;
      throw new Error(
        `Installed plugin "${installResult.pluginId}" could not be loaded${detail}.`,
      );
    }

    return desktopPluginInstallFromArtifactResultSchema.parse({
      ...installResult,
      descriptor,
    });
  }

  override async refreshIntegrationResource(input: LinkedResourceInput) {
    const connection = (await this.listIntegrationConnections()).find((row) => row.id === input.connectionId);
    const plugin = connection ? this.getPlugin(connection.pluginId) : null;
    if (!connection || !plugin) throw new Error("Connection or plugin is unavailable.");
    const read = (request: { connectionId: string; actionId: string; input: JsonInputObject }) => this.executeIntegrationAction(request, { deadlineAt: Date.now() + 30_000 }, { requiredRiskLevel: "read", expectedConnection: connection });
    return refreshLinkedIntegrationResource(input, this.getIntegrationResources(), { connection, plugin, execute: read, read });
  }
  private resources?: StoredIntegrationResources;
  override getIntegrationResources() {
    if (this.integrationStorage !== undefined) return this.integrationStorage.resources;
    this.resources ??= new StoredIntegrationResources(this.storedAuthStore);
    return this.resources;
  }
  private operations?: IntegrationOperationService;
  override getIntegrationOperations(): IntegrationOperationService {
    if (this.integrationStorage === undefined && this.storedAuthStore === NOOP_DESKTOP_PLUGIN_STORED_AUTH_STORE) throw new Error("Durable proposal storage is unavailable.");
    this.operations ??= new IntegrationOperationService(this.integrationStorage?.operations ?? new StoredIntegrationOperations(this.storedAuthStore), async (id) => {
      const connection = (await this.connections.list()).find((row) => row.id === id);
      if (connection === undefined) throw new Error("Connection unavailable.");
      const plugin = this.getPlugin(connection.pluginId);
      if (plugin === null) throw new Error("Plugin unavailable.");
      return { connection: this.applyDestinationPolicy(describeIntegrationConnection(connection, plugin)), plugin,
        execute: (request) => super.executeAction({ pluginId: connection.pluginId, actionId: request.actionId, input: request.input, auth: connection.auth, connectionConfig: connectionConfig(connection) }, { deadlineAt: Date.now() + 30_000 }),
        read: (request) => super.executeAction({ pluginId: connection.pluginId, actionId: request.actionId, input: request.input, auth: connection.auth, connectionConfig: connectionConfig(connection) }, { deadlineAt: Date.now() + 30_000 }, { requiredRiskLevel: "read" }),
      };
    }, this.integrationStorage?.customerReports);
    return this.operations;
  }

  override getCustomerReports() {
    if (this.integrationStorage?.customerReports === undefined) return super.getCustomerReports();
    return this.integrationStorage.customerReports;
  }

  private customerReportIntake?: CustomerReportIntakeService;
  override getCustomerReportIntake(): CustomerReportIntakeService {
    const intakes = this.integrationStorage?.customerReportIntakes;
    if (intakes === undefined || this.integrationStorage?.customerReports === undefined) return super.getCustomerReportIntake();
    this.customerReportIntake ??= new CustomerReportIntakeService(intakes, this.integrationStorage.customerReports, {
      linkedOperation: (operationId) => this.integrationStorage?.operations.get(operationId) ?? Promise.resolve(null),
    });
    return this.customerReportIntake;
  }

  override async refreshIntegrationResources(threadId: string) {
    const operations = await this.getIntegrationOperations().list(threadId);
    const saved = await this.connections.list();
    for (const operation of operations.filter((row) => row.status === "succeeded" || row.status === "reconciled")) {
      // The saved connection carries the ticket mapping the extractor needs; the operation only remembers name and target.
      const connection = saved.find((row) => row.id === operation.connectionId)
        ?? { id: operation.connectionId, name: operation.connectionName, pluginId: operation.pluginId, target: operation.target };
      const resources = extractIntegrationResources(threadId, { id: connection.id, name: connection.name, pluginId: connection.pluginId, target: operation.target, ticketMapping: "ticketMapping" in connection ? connection.ticketMapping : undefined }, operation.result, typeof operation.input.class === "string" ? operation.input.class : undefined);
      await this.getIntegrationResources().save(resources.map((resource) => ({ ...resource, observedAt: operation.updatedAt })));
    }
    return this.getIntegrationResources().list(threadId);
  }

  override async listIntegrationConnections(): Promise<IntegrationConnection[]> {
    return (await this.connections.list()).map((connection) =>
      this.applyDestinationPolicy(describeIntegrationConnection(connection, this.getPlugin(connection.pluginId))));
  }

  private applyDestinationPolicy(connection: IntegrationConnection): IntegrationConnection {
    return applyIntegrationDestinationPolicy(connection, {
      [connection.pluginId]: readAllowedBaseUrlsForPlugin(connection.pluginId),
    });
  }

  override saveIntegrationConnection(input: DesktopIntegrationConnectionInput): Promise<void> {
    // The plugin's own validator decides what is stored, so a normalized value such as a URL without a trailing slash is what runs later.
    const config = input.config === undefined ? undefined : this.registry.validateConnectionConfig(input.pluginId, input.configVersion ?? 0, input.config);
    return this.connections.save({ ...input, config }, this.getPlugin(input.pluginId));
  }

  override removeIntegrationConnection(id: string): Promise<void> {
    return this.connections.remove(id);
  }

  override async executeIntegrationAction(
    request: { connectionId: string; actionId: string; input: JsonInputObject },
    operation?: DesktopPluginOperationContext,
    policy?: DesktopPluginExecutionPolicy,
  ): Promise<DesktopPluginExecutionResult> {
    const connection = (await this.connections.list()).find((row) => row.id === request.connectionId);
    if (connection === undefined || !connection.enabled) throw new Error("Integration connection is missing or disabled.");
    const plugin = this.getPlugin(connection.pluginId);
    if (plugin === null || this.applyDestinationPolicy(describeIntegrationConnection(connection, plugin)).availability === "destination_blocked") {
      throw new Error("Integration destination is not allowed by host policy.");
    }
    if (plugin.actions.find((row) => row.id === request.actionId)?.riskLevel !== "read") throw new Error("Writes require a stored, engineer-approved proposal.");
    // Checked on the same record whose credentials run below, so the result cannot describe another endpoint.
    const expected = policy?.expectedConnection;
    if (expected !== undefined) {
      const current = describeIntegrationConnection(connection, plugin);
      if (current.target !== expected.target || current.revision !== expected.revision) throw new Error("Connection changed. Retry the read.");
    }
    // Call the registry directly: never merge another instance's default auth.
    return super.executeAction({ pluginId: connection.pluginId, actionId: request.actionId, input: request.input, auth: connection.auth, connectionConfig: connectionConfig(connection) }, operation, policy);
  }

  override async executeAction(
    request: DesktopPluginExecutionRequest,
    operation?: DesktopPluginOperationContext,
    policy?: DesktopPluginExecutionPolicy,
  ): Promise<DesktopPluginExecutionResult> {
    const plugin = this.getPlugin(request.pluginId);
    let auth = jsonInputObjectSchema.parse(request.auth ?? {});

    if (plugin !== null) {
      const storedValues = await this.storedAuthStore.get(request.pluginId);
      const storedAuth = resolveStoredAuth(plugin.auth.fields, storedValues);
      auth = applyFieldDefaults(plugin.auth.fields, {
        ...storedAuth,
        ...auth,
      });
    }

    return super.executeAction({
      ...request,
      auth,
    }, operation, policy);
  }
}

export function createDesktopNodePluginRuntimeService(
  localPluginDirectories = defaultLocalPluginDirectories(),
  storedAuthStore: DesktopPluginStoredAuthStore = NOOP_DESKTOP_PLUGIN_STORED_AUTH_STORE,
  integrationStorage?: DesktopIntegrationStorage,
): DesktopPluginRuntimeService {
  return new DesktopNodePluginRuntimeService(
    storedAuthStore,
    localPluginDirectories,
    integrationStorage,
  );
}
