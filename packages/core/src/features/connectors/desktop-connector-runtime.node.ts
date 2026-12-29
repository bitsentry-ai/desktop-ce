import { jsonInputObjectSchema, jsonValueSchema, type JsonInputObject, type JsonObject, type JsonValue } from "../../shared/json";
import { getErrorMessage } from "../../shared/errors";
import { refreshLinkedConnectorResource, type LinkedResourceInput, StoredConnectorResources, extractConnectorResources } from "./connector-resources";
import { ConnectorOperationService } from "./connector-operations";
import { CustomerReportIntakeService } from "./customer-report-intake-service";
import { StoredConnectorOperations } from "./connector-operation-store";
import { type ConnectorConnectionStorage, ConnectorConnectionStore } from "./connector-connection-store";
import { applyConnectorDestinationPolicy, describeConnectorConnection, type DesktopConnectorConnectionInput, type ConnectorConnection, type ConnectorConnectionInput } from "./connector-connections";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  DesktopConnectorExecutionRequest,
  DesktopConnectorExecutionResult,
  DesktopConnectorFieldDefinition,
  DesktopConnectorOperationContext,
  DesktopConnectorInstallFromArtifactRequest,
  DesktopConnectorInstallFromArtifactResult,
  DesktopConnectorInstallResult,
} from "./connectors.types";
import {
  assertSupportedConnectorContractVersion,
  desktopConnectorInstallFromArtifactRequestSchema,
  desktopConnectorInstallFromArtifactResultSchema,
  toConnectorDescriptor,
} from "./connectors.types";
import {
  NOOP_DESKTOP_CONNECTOR_STORED_AUTH_STORE,
  type DesktopConnectorStoredAuthRecord,
  type DesktopConnectorStoredAuthStore,
} from "./desktop-connector-auth-store";
import { loadDesktopLocalConnectors, readConnectorFile } from "./load-desktop-local-connectors";
import {
  DesktopConnectorRegistry,
  DesktopConnectorRuntimeService,
  type DamagedDesktopConnector,
  type DesktopConnectorExecutionPolicy,
  type DesktopConnectorLoadError,
} from "./desktop-connector-registry";

export function resolveConnectorInstallPath(
  installRoot: string,
  connectorId: string,
): string {
  const resolvedInstallRoot = path.resolve(installRoot);
  const installedPath = path.resolve(resolvedInstallRoot, connectorId);
  const relativePath = path.relative(resolvedInstallRoot, installedPath);
  if (
    relativePath.trim().length === 0 ||
    relativePath.startsWith("..") ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(`Invalid connector id: "${connectorId}".`);
  }

  return installedPath;
}

async function installConnectorFromArtifact(input: {
  artifact: Buffer;
  installRoot: string;
}): Promise<DesktopConnectorInstallResult> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "bitsentry-connector-file-"));

  try {
    const entryPath = path.join(tempRoot, "connector.js");
    await writeFile(entryPath, input.artifact);

    const connector = readConnectorFile(entryPath);
    assertSupportedConnectorContractVersion(toConnectorDescriptor(connector));

    const installedPath = resolveConnectorInstallPath(input.installRoot, connector.id);
    await rm(installedPath, { recursive: true, force: true });
    await mkdir(installedPath, { recursive: true });
    await writeFile(path.join(installedPath, "connector.js"), input.artifact);

    return {
      connectorId: connector.id,
      installedPath,
      extractedEntryPath: "connector.js",
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

function defaultLocalConnectorDirectories(): string[] {
  const configured = process.env.BITSENTRY_CONNECTOR_DIR;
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
      path.join(process.cwd(), ".bitsentry", "connectors"),
    ]),
  );
}

export function resolveDesktopConnectorDirectories(
  additionalDirectories: string[] = [],
): string[] {
  return Array.from(
    new Set([
      ...defaultLocalConnectorDirectories(),
      ...additionalDirectories
        .map((directory) => directory.trim())
        .filter((directory) => directory.length > 0),
    ]),
  );
}

function parseStoredBooleanField(field: DesktopConnectorFieldDefinition, rawValue: unknown, normalized: string | undefined): boolean {
  if (typeof rawValue === "boolean") return rawValue;
  if (normalized !== "true" && normalized !== "false") {
    throw new Error(`Stored auth field "${field.key}" for connector auth must be true or false.`);
  }
  return normalized === "true";
}

function parseStoredNumberField(field: DesktopConnectorFieldDefinition, rawValue: unknown, normalized: string | undefined): number {
  if (typeof rawValue === "number" && Number.isFinite(rawValue)) return rawValue;
  const numeric = Number(normalized);
  if (!Number.isFinite(numeric)) {
    throw new Error(`Stored auth field "${field.key}" for connector auth must be a number.`);
  }
  return numeric;
}

function parseStoredStringArrayField(field: DesktopConnectorFieldDefinition, rawValue: unknown): string[] {
  if (Array.isArray(rawValue)) {
    return rawValue.filter((item): item is string => typeof item === "string")
      .map((item) => item.trim()).filter((item) => item.length > 0);
  }
  if (typeof rawValue !== "string") {
    throw new Error(`Stored auth field "${field.key}" for connector auth must be a string array.`);
  }
  return rawValue.split(/\r?\n|,/).map((item) => item.trim()).filter((item) => item.length > 0);
}

function parseStoredStringField(field: DesktopConnectorFieldDefinition, rawValue: unknown): string {
  if (typeof rawValue !== "string") {
    throw new Error(`Stored auth field "${field.key}" for connector auth must be a string.`);
  }
  if (field.enumValues !== undefined && !field.enumValues.includes(rawValue)) {
    throw new Error(`Stored auth field "${field.key}" for connector auth must be one of: ${field.enumValues.join(", ")}.`);
  }
  return rawValue;
}

/** Converts a stored value to its field's type. Throws an error that names the field when it does not fit. */
export function parseStoredFieldValue(
  field: DesktopConnectorFieldDefinition,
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
  fields: DesktopConnectorFieldDefinition[],
  storedValues: DesktopConnectorStoredAuthRecord,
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
  fields: DesktopConnectorFieldDefinition[],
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
function connectionConfig(connection: ConnectorConnectionInput) {
  return connection.config === undefined ? undefined : { version: connection.configVersion ?? 0, value: connection.config };
}

/** Where a host keeps connections, linked resources and write proposals. Without one, the credential-store records are used. */
export interface DesktopConnectorStorage {
  connections: ConnectorConnectionStorage;
  resources: import("./connector-resources").ConnectorResourceStore;
  operations: import("./connector-operations").ConnectorOperationStore;
  customerReports?: import("./customer-reports").CustomerReportStore;
  customerReportIntakes?: import("./customer-report-intake").CustomerReportIntakeStore;
}

function readAllowedBaseUrlsForConnector(
  connectorId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const prefix = connectorId.replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase();
  const candidates = [env[`${prefix}_ALLOWED_BASE_URLS`]];
  if (connectorId === "outline") {
    candidates.push(env.OUTLINE_ALLOWED_API_BASES);
  }
  const combined = candidates
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(",");
  return combined.length > 0 ? combined : undefined;
}

class DesktopNodeConnectorRuntimeService extends DesktopConnectorRuntimeService {
  private readonly connections: ConnectorConnectionStorage;
  private loadErrors: DesktopConnectorLoadError[] = [];
  constructor(
    private readonly storedAuthStore: DesktopConnectorStoredAuthStore,
    private readonly localConnectorDirectories: string[],
    private readonly connectorStorage?: DesktopConnectorStorage,
  ) {
    super(new DesktopConnectorRegistry());
    this.connections = connectorStorage?.connections ?? new ConnectorConnectionStore(storedAuthStore);
    this.reloadRegistry();
  }

  private reloadRegistry(): void {
    const loadErrors: DesktopConnectorLoadError[] = [];
    const loadedConnectors = loadDesktopLocalConnectors(this.localConnectorDirectories, {
      onError: ({ entryPath, cause }) => {
        loadErrors.push({ entryPath, message: getErrorMessage(cause) });
      },
    });
    this.registry = new DesktopConnectorRegistry(
      loadedConnectors,
      {
        localConnectorDirectories: this.localConnectorDirectories,
        reloadConnectors: () => {
          this.reloadRegistry();
          return Promise.resolve();
        },
      },
      (error) => {
        loadErrors.push(error);
        console.error(
          `[desktop-connector-loader] Failed to register connector at ${error.entryPath}: ${error.message}`,
        );
      },
    );
    this.loadErrors = loadErrors;
  }

  override getConnectorLoadErrors(): DesktopConnectorLoadError[] {
    return [...this.loadErrors];
  }

  override getDamagedConnectors(): DamagedDesktopConnector[] {
    const roots = new Set(this.localConnectorDirectories.map((directory) => path.resolve(directory)));
    return this.loadErrors.map(({ entryPath, message }) => {
      // The connector's own folder or file is the one directly inside the nearest connector directory.
      let installedPath = path.resolve(entryPath);
      while (!roots.has(path.dirname(installedPath))) installedPath = path.dirname(installedPath);
      return { id: path.basename(installedPath), reason: message, installedPath };
    });
  }

  /** Deletes only the connector's own files. Its settings, connections and logins are kept for the next install. */
  override async removeDamagedConnector(id: string): Promise<void> {
    // The CLI writes to the same folder, so the connector may have been repaired since the last load.
    this.reloadRegistry();
    const damaged = this.getDamagedConnectors().find((connector) => connector.id === id);
    if (damaged === undefined) throw new Error(`Connector "${id}" is not damaged.`);
    await rm(damaged.installedPath, { recursive: true, force: true });
    this.reloadRegistry();
  }

  override async installFromArtifact(
    input: DesktopConnectorInstallFromArtifactRequest,
  ): Promise<DesktopConnectorInstallFromArtifactResult> {
    const request = desktopConnectorInstallFromArtifactRequestSchema.parse(input);
    const artifact = Buffer.from(request.artifactBase64, "base64");
    if (artifact.length === 0) {
      throw new Error("Connector artifact payload is empty.");
    }

    const installResult = await installConnectorFromArtifact({
      artifact,
      installRoot: request.installRoot ?? this.localConnectorDirectories[0] ?? path.join(process.cwd(), ".bitsentry", "connectors"),
    }).finally(() => { this.reloadRegistry(); });

    const descriptor = this.getConnector(installResult.connectorId);
    if (descriptor === null) {
      const installedEntryPath = path.resolve(installResult.installedPath, installResult.extractedEntryPath);
      const loadError = this.loadErrors.find(
        (error) => path.resolve(error.entryPath) === installedEntryPath,
      );
      const detail = loadError === undefined ? "" : `: ${loadError.message}`;
      throw new Error(
        `Installed connector "${installResult.connectorId}" could not be loaded${detail}.`,
      );
    }

    return desktopConnectorInstallFromArtifactResultSchema.parse({
      ...installResult,
      descriptor,
    });
  }

  override async refreshConnectorResource(input: LinkedResourceInput) {
    const connection = (await this.listConnectorConnections()).find((row) => row.id === input.connectionId);
    const connector = connection ? this.getConnector(connection.connectorId) : null;
    if (!connection || !connector) throw new Error("Connection or connector is unavailable.");
    const read = (request: { connectionId: string; actionId: string; input: JsonInputObject }) => this.executeConnectorAction(request, { deadlineAt: Date.now() + 30_000 }, { requiredRiskLevel: "read", expectedConnection: connection });
    return refreshLinkedConnectorResource(input, this.getConnectorResources(), { connection, connector, execute: read, read });
  }
  private resources?: StoredConnectorResources;
  override getConnectorResources() {
    if (this.connectorStorage !== undefined) return this.connectorStorage.resources;
    this.resources ??= new StoredConnectorResources(this.storedAuthStore);
    return this.resources;
  }
  private operations?: ConnectorOperationService;
  override getConnectorOperations(): ConnectorOperationService {
    if (this.connectorStorage === undefined && this.storedAuthStore === NOOP_DESKTOP_CONNECTOR_STORED_AUTH_STORE) throw new Error("Durable proposal storage is unavailable.");
    this.operations ??= new ConnectorOperationService(this.connectorStorage?.operations ?? new StoredConnectorOperations(this.storedAuthStore), async (id) => {
      const connection = (await this.connections.list()).find((row) => row.id === id);
      if (connection === undefined) throw new Error("Connection unavailable.");
      const connector = this.getConnector(connection.connectorId);
      if (connector === null) throw new Error("Connector unavailable.");
      return { connection: this.applyDestinationPolicy(describeConnectorConnection(connection, connector)), connector,
        execute: (request) => super.executeAction({ connectorId: connection.connectorId, actionId: request.actionId, input: request.input, auth: connection.auth, connectionConfig: connectionConfig(connection) }, { deadlineAt: Date.now() + 30_000 }),
        read: (request) => super.executeAction({ connectorId: connection.connectorId, actionId: request.actionId, input: request.input, auth: connection.auth, connectionConfig: connectionConfig(connection) }, { deadlineAt: Date.now() + 30_000 }, { requiredRiskLevel: "read" }),
      };
    }, this.connectorStorage?.customerReports);
    return this.operations;
  }

  override getCustomerReports() {
    if (this.connectorStorage?.customerReports === undefined) return super.getCustomerReports();
    return this.connectorStorage.customerReports;
  }

  private customerReportIntake?: CustomerReportIntakeService;
  override getCustomerReportIntake(): CustomerReportIntakeService {
    const intakes = this.connectorStorage?.customerReportIntakes;
    if (intakes === undefined || this.connectorStorage?.customerReports === undefined) return super.getCustomerReportIntake();
    this.customerReportIntake ??= new CustomerReportIntakeService(intakes, this.connectorStorage.customerReports, {
      linkedOperation: (operationId) => this.connectorStorage?.operations.get(operationId) ?? Promise.resolve(null),
    });
    return this.customerReportIntake;
  }

  override async refreshConnectorResources(threadId: string) {
    const operations = await this.getConnectorOperations().list(threadId);
    const saved = await this.connections.list();
    for (const operation of operations.filter((row) => row.status === "succeeded" || row.status === "reconciled")) {
      // The saved connection carries the ticket mapping the extractor needs; the operation only remembers name and target.
      const connection = saved.find((row) => row.id === operation.connectionId)
        ?? { id: operation.connectionId, name: operation.connectionName, connectorId: operation.connectorId, target: operation.target };
      const resources = extractConnectorResources(threadId, { id: connection.id, name: connection.name, connectorId: connection.connectorId, target: operation.target, ticketMapping: "ticketMapping" in connection ? connection.ticketMapping : undefined }, operation.result, typeof operation.input.class === "string" ? operation.input.class : undefined);
      await this.getConnectorResources().save(resources.map((resource) => ({ ...resource, observedAt: operation.updatedAt })));
    }
    return this.getConnectorResources().list(threadId);
  }

  override async listConnectorConnections(): Promise<ConnectorConnection[]> {
    return (await this.connections.list()).map((connection) =>
      this.applyDestinationPolicy(describeConnectorConnection(connection, this.getConnector(connection.connectorId))));
  }

  private applyDestinationPolicy(connection: ConnectorConnection): ConnectorConnection {
    return applyConnectorDestinationPolicy(connection, {
      [connection.connectorId]: readAllowedBaseUrlsForConnector(connection.connectorId),
    });
  }

  override saveConnectorConnection(input: DesktopConnectorConnectionInput): Promise<void> {
    // The connector's own validator decides what is stored, so a normalized value such as a URL without a trailing slash is what runs later.
    const config = input.config === undefined ? undefined : this.registry.validateConnectionConfig(input.connectorId, input.configVersion ?? 0, input.config);
    return this.connections.save({ ...input, config }, this.getConnector(input.connectorId));
  }

  override removeConnectorConnection(id: string): Promise<void> {
    return this.connections.remove(id);
  }

  override async executeConnectorAction(
    request: { connectionId: string; actionId: string; input: JsonInputObject },
    operation?: DesktopConnectorOperationContext,
    policy?: DesktopConnectorExecutionPolicy,
  ): Promise<DesktopConnectorExecutionResult> {
    const connection = (await this.connections.list()).find((row) => row.id === request.connectionId);
    if (connection === undefined || !connection.enabled) throw new Error("Connection is missing or disabled.");
    const connector = this.getConnector(connection.connectorId);
    if (connector === null || this.applyDestinationPolicy(describeConnectorConnection(connection, connector)).availability === "destination_blocked") {
      throw new Error("Connector destination is not allowed by host policy.");
    }
    if (connector.actions.find((row) => row.id === request.actionId)?.riskLevel !== "read") throw new Error("Writes require a stored, engineer-approved proposal.");
    // Checked on the same record whose credentials run below, so the result cannot describe another endpoint.
    const expected = policy?.expectedConnection;
    if (expected !== undefined) {
      const current = describeConnectorConnection(connection, connector);
      if (current.target !== expected.target || current.revision !== expected.revision) throw new Error("Connection changed. Retry the read.");
    }
    // Call the registry directly: never merge another instance's default auth.
    return super.executeAction({ connectorId: connection.connectorId, actionId: request.actionId, input: request.input, auth: connection.auth, connectionConfig: connectionConfig(connection) }, operation, policy);
  }

  override async executeAction(
    request: DesktopConnectorExecutionRequest,
    operation?: DesktopConnectorOperationContext,
    policy?: DesktopConnectorExecutionPolicy,
  ): Promise<DesktopConnectorExecutionResult> {
    const connector = this.getConnector(request.connectorId);
    let auth = jsonInputObjectSchema.parse(request.auth ?? {});

    if (connector !== null) {
      const storedValues = await this.storedAuthStore.get(request.connectorId);
      const storedAuth = resolveStoredAuth(connector.auth.fields, storedValues);
      auth = applyFieldDefaults(connector.auth.fields, {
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

export function createDesktopNodeConnectorRuntimeService(
  localConnectorDirectories = defaultLocalConnectorDirectories(),
  storedAuthStore: DesktopConnectorStoredAuthStore = NOOP_DESKTOP_CONNECTOR_STORED_AUTH_STORE,
  connectorStorage?: DesktopConnectorStorage,
): DesktopConnectorRuntimeService {
  return new DesktopNodeConnectorRuntimeService(
    storedAuthStore,
    localConnectorDirectories,
    connectorStorage,
  );
}
