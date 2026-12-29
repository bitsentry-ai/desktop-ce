import { jsonInputObjectSchema } from "../../shared/json";
import type { JsonInputObject, JsonObject } from "../../shared/json";
import { randomUUID } from "crypto";
import log from "electron-log";
import { z } from "zod";
import { errorSourceTypeSchema, logLevelThresholdSchema } from "./error-sources.schemas";
import { getErrorMessage } from "../../shared/errors";
import { SqliteErrorSourcesRepositoryAdapter, type ErrorSourceDatabase } from "./desktop-sqlite-error-sources.adapter";
import { SqliteErrorIssuesRepositoryAdapter, type ErrorIssueDatabase } from "./desktop-sqlite-error-issues.adapter";
import { SqliteErrorEventsRepositoryAdapter, type ErrorEventDatabase } from "./desktop-sqlite-error-events.adapter";
import { ErrorSourceSyncService } from "./desktop-error-source-sync.service";
import { SyncSchedulerService } from "./desktop-sync-scheduler.service";
import type { DesktopOauthManagerService, DesktopOAuthSettingsDatabase } from "./desktop-oauth-manager";
import type {
  ErrorSource,
  ErrorSourceConfiguration,
  ErrorSourceType,
  UpdateErrorSourceInput,
} from "./desktop-error-sources.types";
import type {
  DesktopConnectorDataSourceSetupField,
  DesktopConnectorPersistedDataSourceSetup,
  DesktopConnectorRuntimeService,
} from "../connectors";
import { createDesktopNodeConnectorRuntimeService } from "../connectors/node";
import {
  resolveErrorSourceCredentials,
  type ErrorSourceCredentials,
  type ErrorSourceCredentialsStore,
} from "./resolve-error-source-credentials";
import {
  hasErrorSourceProviderAction,
  resolveErrorSourceProviderActionId,
} from "./desktop-connector-error-source-actions";
import {
  buildGenericConnectorQueryInput,
  buildConnectorAuthFromSource,
  readConfiguredStringArray as readStringArray,
  readConnectorIssueBatch,
  readSourceConnectorId,
} from "./desktop-error-source-connector-helpers";
import { withSourceCredentialsLock } from "./withSourceCredentialsLock";

const INTERRUPTED_SYNC_MESSAGE =
  "Previous sync was interrupted before completion.";
const handlerPayloadSchema = jsonInputObjectSchema;
const createErrorSourcePayloadSchema = z
  .object({
    connectorId: z.string().min(1),
    sourceType: errorSourceTypeSchema,
    name: z.string().min(1),
    setupValues: handlerPayloadSchema.optional(),
    configuration: handlerPayloadSchema.optional(),
    additionalMetadata: handlerPayloadSchema.optional(),
    logLevelThreshold: logLevelThresholdSchema.optional(),
    syncEnabled: z.boolean().optional(),
    autoDiagnosisEnabled: z.boolean().optional(),
  })
  .loose();
type CreateErrorSourcePayload = z.infer<typeof createErrorSourcePayloadSchema>;
const updateErrorSourcePayloadSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    setupValues: handlerPayloadSchema.optional(),
    configuration: handlerPayloadSchema.optional(),
    additionalMetadata: handlerPayloadSchema.optional(),
    logLevelThreshold: logLevelThresholdSchema.optional(),
    syncEnabled: z.boolean().optional(),
    autoDiagnosisEnabled: z.boolean().optional(),
  })
  .loose();
type UpdateErrorSourcePayload = z.infer<typeof updateErrorSourcePayloadSchema>;
const probeConnectionPayloadSchema = z.object({
  connectorId: z.string().min(1),
  sourceType: errorSourceTypeSchema,
  setupValues: handlerPayloadSchema.optional(),
});
type ProbeConnectionPayload = z.infer<typeof probeConnectionPayloadSchema>;
const initiateOAuthPayloadSchema = z.object({
  connectorId: z.string().min(1),
  sourceType: errorSourceTypeSchema,
  setupValues: handlerPayloadSchema.optional(),
  clientId: z.string().optional(),
  redirectUri: z.string().optional(),
});
type InitiateOAuthPayload = z.infer<typeof initiateOAuthPayloadSchema>;
const completeOAuthPayloadSchema = z
  .object({
    connectorId: z.string().min(1),
    sourceType: errorSourceTypeSchema,
    setupValues: handlerPayloadSchema.optional(),
    code: z.string().min(1),
    state: z.string().min(1),
    clientId: z.string().optional(),
    clientSecret: z.string().optional(),
    redirectUri: z.string().optional(),
    name: z.string().optional(),
    additionalMetadata: handlerPayloadSchema.optional(),
    logLevelThreshold: logLevelThresholdSchema.optional(),
    syncEnabled: z.boolean().optional(),
    autoDiagnosisEnabled: z.boolean().optional(),
  })
  .loose();
type CompleteOAuthPayload = z.infer<typeof completeOAuthPayloadSchema>;
type ProbeOrganization = { id: string; name: string };
type ProbeProject = { id: string; name: string; orgId: string };
const idPayloadSchema = z.object({ id: z.string().min(1) });
const triggerSyncPayloadSchema = z
  .object({ id: z.string().optional() })
  .optional()
  .default({});
type DesktopOauthManagerServiceClass = new (
  db: DesktopOAuthSettingsDatabase,
  connectorRuntime?: DesktopConnectorRuntimeService,
) => DesktopOauthManagerService;

let syncScheduler: SyncSchedulerService | null = null;
let interruptedSyncRecovery: Promise<void> | null = null;

function readPayloadRecord(value: unknown): JsonInputObject | null {
  const parsed = handlerPayloadSchema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }

  return null;
}

function readCreateErrorSourcePayload(
  payload: unknown,
): CreateErrorSourcePayload {
  return createErrorSourcePayloadSchema.parse(payload);
}

function readUpdateErrorSourcePayload(
  payload: unknown,
): UpdateErrorSourcePayload {
  return updateErrorSourcePayloadSchema.parse(payload);
}

function readProbeConnectionPayload(payload: unknown): ProbeConnectionPayload {
  return probeConnectionPayloadSchema.parse(payload);
}

function readInitiateOAuthPayload(payload: unknown): InitiateOAuthPayload {
  return initiateOAuthPayloadSchema.parse(payload);
}

function readCompleteOAuthPayload(payload: unknown): CompleteOAuthPayload {
  return completeOAuthPayloadSchema.parse(payload);
}

function nullableNonEmptyString(value: string): string | null {
  if (value.length === 0) {
    return null;
  }

  return value;
}

function applyOptionalOAuthConfiguration(
  configuration: ErrorSourceConfiguration,
  values: {
    oauthClientId?: string;
    oauthClientSecret?: string;
    oauthRedirectUri?: string;
  },
): void {
  if (values.oauthClientId !== undefined) {
    configuration.oauthClientId = values.oauthClientId;
  }
  if (values.oauthClientSecret !== undefined) {
    configuration.oauthClientSecret = values.oauthClientSecret;
  }
  if (values.oauthRedirectUri !== undefined) {
    configuration.oauthRedirectUri = values.oauthRedirectUri;
  }
}

type OAuthConfigurationOverrides = {
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthRedirectUri?: string;
};

function readOAuthConfigurationOverrides(
  configuration: JsonInputObject,
): OAuthConfigurationOverrides {
  const oauthClientId = readOptionalTrimmed(configuration.oauthClientId);
  const oauthClientSecret = readOptionalTrimmed(
    configuration.oauthClientSecret,
  );
  const oauthRedirectUri = readOptionalTrimmed(configuration.oauthRedirectUri);

  const overrides: OAuthConfigurationOverrides = {};
  if (oauthClientId !== undefined) {
    overrides.oauthClientId = oauthClientId;
  }
  if (oauthClientSecret !== undefined) {
    overrides.oauthClientSecret = oauthClientSecret;
  }
  if (oauthRedirectUri !== undefined) {
    overrides.oauthRedirectUri = oauthRedirectUri;
  }

  return overrides;
}

/** Splits the OAuth client secret from the configuration, which SQLite keeps as plain text. */
function takeOAuthClientSecret(configuration: ErrorSourceConfiguration) {
  const { oauthClientSecret, ...rest } = configuration;
  return {
    configuration: rest,
    clientSecret: readOptionalTrimmed(oauthClientSecret),
  };
}

function buildConnectorOAuthConfiguration(input: {
  persistedSetup: DesktopConnectorPersistedDataSourceSetup;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthRedirectUri?: string;
}): ErrorSourceConfiguration {
  const configuration: ErrorSourceConfiguration = {
    ...jsonInputObjectSchema.parse(input.persistedSetup.configuration),
  };
  applyOptionalOAuthConfiguration(configuration, {
    oauthClientId: input.oauthClientId,
    oauthClientSecret: input.oauthClientSecret,
    oauthRedirectUri: input.oauthRedirectUri,
  });
  return configuration;
}

function readOptionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return undefined;
  }

  return normalized;
}

function readSourceType(value: unknown): ErrorSourceType | null {
  const normalized = readOptionalTrimmed(value);
  if (normalized !== undefined) {
    return normalized;
  }

  return null;
}

function readRequiredSourceType(
  value: unknown,
  label: string,
): ErrorSourceType {
  const sourceType = readSourceType(value);
  if (sourceType === null) {
    throw new Error(`${label} requires a sourceType`);
  }

  return sourceType;
}

function readDelimitedStringArray(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(/[,\n]/g)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }

  return readStringArray(value);
}

function readConnectorSetupFieldValue(
  field: DesktopConnectorDataSourceSetupField,
  setupValues: JsonInputObject,
) {
  const rawValue = setupValues[field.key];

  if (field.control === "multiline_list") {
    const items = readDelimitedStringArray(rawValue);
    if (items.length === 0) {
      return undefined;
    }

    return items;
  }

  return readOptionalTrimmed(rawValue);
}

function connectorSetupFieldConfigurationKeys(
  field: DesktopConnectorDataSourceSetupField,
): string[] {
  const keys = new Set([field.key]);
  if (field.key === "owner") {
    keys.add("orgSlug");
  } else if (field.key === "repos") {
    keys.add("projectIds");
  } else if (field.key === "indexUrl") {
    keys.add("baseUrl");
  }
  return [...keys];
}

function connectorSetupConfigurationKeysToReset(
  connectorRuntime: DesktopConnectorRuntimeService,
  connectorId: string,
  setupValues: JsonInputObject,
): string[] {
  const submittedKeys = new Set(Object.keys(setupValues));
  const keys = new Set<string>();
  for (const field of readConnectorDataSourceSetupFields(
    connectorRuntime,
    connectorId,
  )) {
    if (field.control === "password" || !submittedKeys.has(field.key)) {
      continue;
    }

    for (const key of connectorSetupFieldConfigurationKeys(field)) {
      keys.add(key);
    }
  }
  return [...keys];
}

function readConnectorDataSourceSetupFields(
  connectorRuntime: DesktopConnectorRuntimeService,
  connectorId: string,
): DesktopConnectorDataSourceSetupField[] {
  const connector = connectorRuntime.getConnector(connectorId);
  return connector?.metadata?.dataSource?.setupFields ?? [];
}

function hasMatchingErrorSourceConnector(
  connectorRuntime: DesktopConnectorRuntimeService,
  connectorId: string,
  sourceType: ErrorSourceType,
): boolean {
  const errorSource = connectorRuntime.getConnector(connectorId)?.metadata?.dataSource;
  return errorSource?.sourceType === sourceType;
}

async function resolvePersistedConnectorSetup(
  connectorRuntime: DesktopConnectorRuntimeService,
  connectorId: string,
  setupValues: JsonInputObject,
): Promise<DesktopConnectorPersistedDataSourceSetup> {
  const setupFields = readConnectorDataSourceSetupFields(connectorRuntime, connectorId);
  const setupFieldKeys = new Set(setupFields.map((field) => field.key));
  const normalizedSetupValues: JsonInputObject = Object.fromEntries(
    Object.entries(setupValues).filter(([key]) => !setupFieldKeys.has(key)),
  );
  for (const field of setupFields) {
    const value = readConnectorSetupFieldValue(field, setupValues);
    if (value !== undefined) {
      normalizedSetupValues[field.key] = value;
    }
  }

  return connectorRuntime.resolveErrorSourceSetup({
    connectorId,
    setupValues: normalizedSetupValues,
  });
}

function mergeErrorSourceAdditionalMetadata(
  additionalMetadata: JsonInputObject | null | undefined,
  connectorId: string | undefined,
): JsonInputObject | null {
  let nextMetadata: JsonInputObject = {};
  if (additionalMetadata !== null && additionalMetadata !== undefined) {
    nextMetadata = { ...additionalMetadata };
  }

  if (connectorId !== undefined && connectorId.length > 0) {
    nextMetadata.connectorId = connectorId;
  }

  if (Object.keys(nextMetadata).length === 0) {
    return null;
  }

  return nextMetadata;
}

function toRendererErrorSource(source: ErrorSource) {
  const connectorId = readOptionalTrimmed(source.additionalMetadata?.connectorId);
  return {
    id: source.id,
    connectorId,
    sourceType: source.sourceType,
    name: source.name,
    syncEnabled: source.syncEnabled,
    autoDiagnosisEnabled: source.autoDiagnosisEnabled,
    logLevelThreshold: source.logLevelThreshold,
    lastSyncAt: source.lastSyncAt,
    lastSyncStatus: source.lastSyncStatus,
    lastSyncError: source.lastSyncError,
    configuration: sanitizeErrorSourceConfiguration(source.configuration),
  };
}

function sanitizeErrorSourceConfiguration(
  configuration: ErrorSource["configuration"] | null | undefined,
) {
  if (configuration === null || configuration === undefined) {
    return {};
  }

  const sanitized: JsonObject = { ...configuration };
  delete sanitized.oauthClientSecret;
  return sanitized;
}

function readProbeRecord(value: unknown): JsonObject {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as JsonObject;
  }

  return {};
}

function readProbeString(value: unknown, fallback = ""): string {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }

  return fallback;
}

function readProbeOrganizations(data: unknown): ProbeOrganization[] {
  return readUnknownArray(data).map((item) => {
    const record = readProbeRecord(item);
    const id = readProbeString(record.slug, readProbeString(record.id)).trim();
    if (id.length === 0) {
      throw new Error("Connector returned an organization without an id");
    }

    return {
      id,
      name: readProbeString(record.name, id),
    };
  });
}

function readProbeProjects(
  data: unknown,
  orgId: string,
  useSlugAsId: boolean,
): ProbeProject[] {
  return readUnknownArray(data).map((item) => {
    const record = readProbeRecord(item);
    const fallbackId = readProbeString(record.id);
    const slug = readProbeString(record.slug, fallbackId).trim();
    let id = fallbackId.trim();
    if (useSlugAsId) {
      id = slug;
    }
    if (id.length === 0) {
      throw new Error("Connector returned a project without an id");
    }
    let nameFallback = id;
    if (slug.length > 0) {
      nameFallback = slug;
    }

    return {
      id,
      name: readProbeString(record.name, nameFallback),
      orgId: readProbeString(
        record.organizationId ?? record.organization ?? record.orgSlug,
        orgId,
      ),
    };
  });
}

function buildUpdatedErrorSourceConfiguration(input: {
  existingConfiguration: ErrorSource["configuration"];
  payloadConfiguration?: JsonInputObject;
  setupValues: JsonInputObject | null;
  connectorRuntime: DesktopConnectorRuntimeService;
  connectorId: string;
  persistedSetup: DesktopConnectorPersistedDataSourceSetup;
}): JsonInputObject {
  let nextConfiguration: JsonInputObject = {
    ...input.existingConfiguration,
  };
  if (input.payloadConfiguration !== undefined) {
    nextConfiguration = {
      ...nextConfiguration,
      ...input.payloadConfiguration,
    };
  }
  if (input.setupValues !== null) {
    const configurationKeysToReset = new Set(
      connectorSetupConfigurationKeysToReset(
        input.connectorRuntime,
        input.connectorId,
        input.setupValues,
      ),
    );
    if (configurationKeysToReset.size > 0) {
      nextConfiguration = Object.fromEntries(
        Object.entries(nextConfiguration).filter(
          ([key]) => !configurationKeysToReset.has(key),
        ),
      );
    }
  }
  if (Object.keys(input.persistedSetup.configuration).length > 0) {
    nextConfiguration = {
      ...nextConfiguration,
      ...jsonInputObjectSchema.parse(input.persistedSetup.configuration),
    };
  }
  return nextConfiguration;
}

type TokenMetadataUpdate = {
  refreshTokenRef?: string | null;
  expiresAt?: string | null;
  grantedScopes?: string[];
};

function buildTokenMetadataUpdate(
  persistedSetup: DesktopConnectorPersistedDataSourceSetup,
) {
  const tokenReplacement = persistedSetup.accessTokenRef !== undefined;
  const credentialUpdate =
    tokenReplacement || persistedSetup.refreshTokenRef !== undefined;
  const tokenMetadataUpdate: TokenMetadataUpdate = {};
  if (persistedSetup.refreshTokenRef !== undefined) {
    tokenMetadataUpdate.refreshTokenRef = persistedSetup.refreshTokenRef;
  } else if (tokenReplacement) {
    tokenMetadataUpdate.refreshTokenRef = null;
  }
  if (persistedSetup.expiresAt !== undefined) {
    tokenMetadataUpdate.expiresAt = persistedSetup.expiresAt;
  } else if (tokenReplacement) {
    tokenMetadataUpdate.expiresAt = null;
  }
  if (persistedSetup.grantedScopes !== undefined) {
    tokenMetadataUpdate.grantedScopes = persistedSetup.grantedScopes;
  } else if (tokenReplacement) {
    tokenMetadataUpdate.grantedScopes = [];
  }
  return { credentialUpdate, tokenMetadataUpdate };
}

/** Saves the credentials that an edit changes, and returns the earlier ones, or null when they could not be read. */
async function replaceSourceCredentials(
  credentialsStore: ErrorSourceCredentialsStore,
  sourceId: string,
  setup: DesktopConnectorPersistedDataSourceSetup,
  clientSecret: string | undefined,
): Promise<ErrorSourceCredentials | null> {
  const replacesLogin = setup.accessTokenRef !== undefined;
  const previous = await credentialsStore.get(sourceId).catch((error: unknown) => {
    // A new access token is how the user repairs credentials that can no longer be read.
    if (replacesLogin) return null;
    throw error;
  });
  let accessToken = previous?.accessToken ?? null;
  let refreshToken = previous?.refreshToken ?? null;
  if (replacesLogin) {
    accessToken = nullableNonEmptyString(setup.accessTokenRef ?? "");
    refreshToken = null;
  }
  if (setup.refreshTokenRef !== undefined) {
    refreshToken = nullableNonEmptyString(setup.refreshTokenRef ?? "");
  }
  await credentialsStore.set(sourceId, {
    accessToken,
    refreshToken,
    clientSecret: clientSecret ?? previous?.clientSecret,
  });
  return previous;
}

function readConnectorIssueCount(data: unknown): number {
  if (
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    typeof (data as { issueCount?: unknown }).issueCount === "number"
  ) {
    const issueCount = (data as { issueCount: number }).issueCount;
    if (Number.isFinite(issueCount) && issueCount >= 0) {
      return Math.trunc(issueCount);
    }
  }

  return 0;
}

function readUnknownArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readConfiguredOrganizationCount(
  configuration: ErrorSourceConfiguration,
): number {
  return readOptionalTrimmed(configuration.orgSlug) === undefined ? 0 : 1;
}

function isMissingConnectorAuthError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    error.message.startsWith("Missing required auth field:") ||
    error.message.endsWith(" is required")
  );
}

function recoverInterruptedSyncs(
  sourcesRepository: SqliteErrorSourcesRepositoryAdapter,
): Promise<void> {
  if (interruptedSyncRecovery === null) {
    interruptedSyncRecovery = sourcesRepository
      .markInterruptedSyncsFailed(INTERRUPTED_SYNC_MESSAGE)
      .then((count) => {
        if (count > 0) {
          log.warn("[error-sources] Recovered interrupted source syncs", { count });
        }
      })
      .catch((error: unknown) => {
        log.warn(
          "[error-sources] Failed to recover interrupted source syncs:",
          error,
        );
      });
  }
  return interruptedSyncRecovery;
}

/** Stops the scheduled error-source sync and waits for an in-flight sync. */
export async function stopDesktopErrorSourcesSyncScheduler(): Promise<void> {
  const scheduler = syncScheduler;
  syncScheduler = null;
  await scheduler?.stop();
}

export type DesktopErrorSourcesDatabase = ErrorSourceDatabase & ErrorIssueDatabase & ErrorEventDatabase & DesktopOAuthSettingsDatabase;

export function createDesktopErrorSourcesHandlers(
  db: DesktopErrorSourcesDatabase,
  dependencies: {
    OauthManagerService: DesktopOauthManagerServiceClass;
    connectorRuntime?: DesktopConnectorRuntimeService;
    credentialsStore?: ErrorSourceCredentialsStore;
  },
){
  const sourcesRepository = new SqliteErrorSourcesRepositoryAdapter(db);
  const issuesRepository = new SqliteErrorIssuesRepositoryAdapter(db);
  const eventsRepository = new SqliteErrorEventsRepositoryAdapter(db);
  const connectorRuntime =
    dependencies.connectorRuntime ?? createDesktopNodeConnectorRuntimeService();
  const credentialsStore = dependencies.credentialsStore;
  const oauthManager = new dependencies.OauthManagerService(db, connectorRuntime);
  const syncService = new ErrorSourceSyncService(
    sourcesRepository,
    issuesRepository,
    eventsRepository,
    connectorRuntime,
    credentialsStore,
  );
  const syncRecovery = recoverInterruptedSyncs(sourcesRepository);

  if (syncScheduler === null) {
    const scheduler = new SyncSchedulerService(syncService, 10 * 60 * 1000);
    syncScheduler = scheduler;
    void syncRecovery.finally(() => {
      if (syncScheduler === scheduler) scheduler.start();
    });
  }

  function filterProbeOrganizations<T extends { id: string }>(
    orgs: T[],
    requestedOrgSlug: string | undefined,
  ): T[] {
    if (requestedOrgSlug === undefined) {
      return orgs;
    }

    return orgs.filter((org) => org.id === requestedOrgSlug);
  }

  return {
    "errorSources:probeConnection": async (rawPayload: unknown) => {
      const payload = readProbeConnectionPayload(rawPayload);
      const sourceType = payload.sourceType;
      const connectorId = payload.connectorId.trim();
      const setupValues = readPayloadRecord(payload.setupValues) ?? {};
      const persistedSetup = await resolvePersistedConnectorSetup(
        connectorRuntime,
        connectorId,
        setupValues,
      );
      const requestedOrgSlug = readOptionalTrimmed(
        persistedSetup.configuration.orgSlug,
      );
      const connector = connectorRuntime.getConnector(connectorId);

      log.info("[error-sources] probeConnection:start", {
        type: sourceType,
        org: requestedOrgSlug ?? "<auto>",
      });

      if (connector?.metadata?.dataSource?.sourceType !== sourceType) {
        throw new Error(
          `Error source connector "${connectorId}" does not match source type ${sourceType}`,
        );
      }
      if (!hasErrorSourceProviderAction(connector, "listOrganizations")) {
        throw new Error(
          `Error source connector "${connectorId}" does not expose listOrganizations for connection probing`,
        );
      }

      try {
        const auth = await connectorRuntime.buildErrorSourceProbeAuth({
          connectorId,
          persistedSetup,
        });
        const orgResult = await connectorRuntime.executeAction({
          connectorId,
          actionId: resolveErrorSourceProviderActionId({
            runtime: connectorRuntime,
            connectorId,
            sourceType,
            action: "listOrganizations",
          }),
          auth,
          input: {},
        });
        if (!orgResult.ok) {
          throw new Error(orgResult.summary);
        }
        const visibleOrgs = filterProbeOrganizations(
          readProbeOrganizations(orgResult.data),
          requestedOrgSlug,
        );
        const projectIdFieldUsesSlug =
          connectorRuntime.getErrorSourceProbeProjectIdentity(connectorId) === "slug";
        const canListProjects = hasErrorSourceProviderAction(
          connector,
          "listProjects",
        );

        const projects: ProbeProject[] = [];
        if (canListProjects) {
          for (const org of visibleOrgs) {
            const projectResult = await connectorRuntime.executeAction({
              connectorId,
              actionId: resolveErrorSourceProviderActionId({
                runtime: connectorRuntime,
                connectorId,
                sourceType,
                action: "listProjects",
              }),
              auth,
              input: {
                orgSlug: org.id,
              },
            });
            if (!projectResult.ok) {
              throw new Error(projectResult.summary);
            }
            projects.push(
              ...readProbeProjects(
                projectResult.data,
                org.id,
                projectIdFieldUsesSlug,
              ),
            );
          }
        }

        const organizations: ProbeOrganization[] = visibleOrgs.map((org) => ({
          id: org.id,
          name: org.name,
        }));

        log.info("[error-sources] probeConnection:success", {
          type: sourceType,
          organizations: organizations.length,
          projects: projects.length,
        });
        return { organizations, projects };
      } catch (error) {
        log.warn("[error-sources] probeConnection:failed", error);
        const detail = getErrorMessage(error);
        throw new Error(`Probe failed: ${detail}`, { cause: error });
      }
    },

    "errorSources:getAll": async () => {
      await syncRecovery;
      const data = await sourcesRepository.findMany();
      return {
        data: data.map((source) => toRendererErrorSource(source)),
        total: data.length,
      };
    },

    "errorSources:create": async (rawPayload: unknown) => {
      const payload = readCreateErrorSourcePayload(rawPayload);
      const sourceType = payload.sourceType;
      const connectorId = payload.connectorId.trim();
      const setupValues = readPayloadRecord(payload.setupValues) ?? {};
      const persistedSetup = await resolvePersistedConnectorSetup(
        connectorRuntime,
        connectorId,
        setupValues,
      );
      const useConnectorCreatePath = hasMatchingErrorSourceConnector(
        connectorRuntime,
        connectorId,
        sourceType,
      );
      const sourceName = payload.name;

      if (!useConnectorCreatePath) {
        throw new Error(
          `Error source connector "${connectorId}" does not match source type ${sourceType}`,
        );
      }

      let customConnectorConfiguration: ErrorSourceConfiguration = {
          ...persistedSetup.configuration,
          ...readPayloadRecord(payload.configuration),
        };

        const sourceId = randomUUID();
        const credentials = {
          accessToken: nullableNonEmptyString(persistedSetup.accessTokenRef ?? ""),
          refreshToken: persistedSetup.refreshTokenRef ?? null,
        };
        if (credentialsStore !== undefined) {
          const { configuration, clientSecret } = takeOAuthClientSecret(customConnectorConfiguration);
          customConnectorConfiguration = configuration;
          await credentialsStore.set(sourceId, { ...credentials, clientSecret });
        }
        try {
          const created = await sourcesRepository.create({
          id: sourceId,
          sourceType,
          name: sourceName,
          additionalMetadata: mergeErrorSourceAdditionalMetadata(
            readPayloadRecord(payload.additionalMetadata),
            connectorId,
          ),
          accessTokenRef: credentialsStore === undefined ? credentials.accessToken : null,
          refreshTokenRef: credentialsStore === undefined ? credentials.refreshToken : null,
          expiresAt: persistedSetup.expiresAt ?? null,
          grantedScopes: persistedSetup.grantedScopes ?? [],
          configuration: customConnectorConfiguration,
          logLevelThreshold: payload.logLevelThreshold ?? "error",
          syncEnabled: payload.syncEnabled !== false,
          autoDiagnosisEnabled: payload.autoDiagnosisEnabled === true,
          });
          return toRendererErrorSource(created);
        } catch (error) {
          if (credentialsStore !== undefined) {
            await credentialsStore.clear(sourceId);
          }
          throw error;
        }
    },

    "errorSources:update": async (rawPayload: unknown) => {
      const payload = readUpdateErrorSourcePayload(rawPayload);
      const existing = await sourcesRepository.findById(payload.id);
      if (existing === null)
        throw new Error(`Error source ${payload.id} not found`);
      const setupValues = readPayloadRecord(payload.setupValues);
      const connectorId = readSourceConnectorId(existing);
      let persistedSetup: DesktopConnectorPersistedDataSourceSetup = {
        configuration: {},
      };
      if (setupValues !== null) {
        persistedSetup = await resolvePersistedConnectorSetup(
          connectorRuntime,
          connectorId,
          setupValues,
        );
      }
      if (
        !hasMatchingErrorSourceConnector(
          connectorRuntime,
          connectorId,
          existing.sourceType,
        )
      ) {
        throw new Error(
          `Error source connector "${connectorId}" does not match source type ${existing.sourceType}`,
        );
      }

      const nextConfiguration = buildUpdatedErrorSourceConfiguration({
        existingConfiguration: existing.configuration,
        payloadConfiguration: payload.configuration,
        setupValues,
        connectorRuntime,
        connectorId,
        persistedSetup,
      });
      const { credentialUpdate, tokenMetadataUpdate } =
        buildTokenMetadataUpdate(persistedSetup);
      const saveRow = async (
        changes: Pick<UpdateErrorSourceInput, "accessTokenRef" | "refreshTokenRef" | "configuration">,
      ) => {
        const updated = await sourcesRepository.update({
          id: existing.id,
          name: readOptionalTrimmed(payload.name),
          additionalMetadata:
            readPayloadRecord(payload.additionalMetadata) ?? undefined,
          ...tokenMetadataUpdate,
          ...changes,
          logLevelThreshold: payload.logLevelThreshold,
          syncEnabled: payload.syncEnabled,
          autoDiagnosisEnabled: payload.autoDiagnosisEnabled,
        });
        if (updated === null)
          throw new Error(`Error source ${payload.id} not found`);
        return toRendererErrorSource(updated);
      };

      if (credentialsStore === undefined) {
        return saveRow({ accessTokenRef: persistedSetup.accessTokenRef, configuration: nextConfiguration });
      }
      const { configuration, clientSecret } = takeOAuthClientSecret(nextConfiguration);
      if (!credentialUpdate && clientSecret === undefined) return saveRow({ configuration });
      return withSourceCredentialsLock(existing.id, async () => {
        const previous = await replaceSourceCredentials(credentialsStore, existing.id, persistedSetup, clientSecret);
        try {
          return await saveRow({ configuration, accessTokenRef: null, refreshTokenRef: null });
        } catch (error) {
          // The row still describes the old login, so the old login must stay with it.
          if (previous !== null) await credentialsStore.set(existing.id, previous);
          throw error;
        }
      });
    },

    "errorSources:delete": async (rawPayload: unknown) => {
      const payload = idPayloadSchema.parse(rawPayload);
      const source = await sourcesRepository.findById(payload.id);
      if (source === null) {
        return { success: true };
      }

      await withSourceCredentialsLock(source.id, async () => {
        await sourcesRepository.remove(source.id);
        await credentialsStore?.clear(source.id);
      });
      return { success: true };
    },

    "errorSources:initiateOAuth": async (rawPayload: unknown) => {
      const payload = readInitiateOAuthPayload(rawPayload);
      const sourceType = readRequiredSourceType(
        payload.sourceType,
        "OAuth initiation",
      );
      const connectorId = payload.connectorId.trim();
      const setupValues = readPayloadRecord(payload.setupValues) ?? {};
      const persistedSetup = await resolvePersistedConnectorSetup(
        connectorRuntime,
        connectorId,
        setupValues,
      );
      const oauthConfigOverrides = readOAuthConfigurationOverrides(
        jsonInputObjectSchema.parse(persistedSetup.configuration),
      );
      const baseUrl = readOptionalTrimmed(jsonInputObjectSchema.parse(persistedSetup.configuration).baseUrl);
      log.info("[error-sources] initiateOAuth:start", { sourceType });
      return oauthManager.initiateOAuth(sourceType, {
        connectorId,
        clientId:
          readOptionalTrimmed(payload.clientId) ??
          oauthConfigOverrides.oauthClientId,
        redirectUri:
          readOptionalTrimmed(payload.redirectUri) ??
          oauthConfigOverrides.oauthRedirectUri,
        baseUrl,
      });
    },

    "errorSources:completeOAuth": async (rawPayload: unknown) => {
      const payload = readCompleteOAuthPayload(rawPayload);
      const sourceType = readRequiredSourceType(
        payload.sourceType,
        "OAuth completion",
      );
      const code = payload.code.trim();
      const state = payload.state.trim();
      const connectorId = payload.connectorId.trim();
      const setupValues = readPayloadRecord(payload.setupValues) ?? {};
      const persistedSetup = await resolvePersistedConnectorSetup(
        connectorRuntime,
        connectorId,
        setupValues,
      );
      const oauthConfigOverrides = readOAuthConfigurationOverrides(
        jsonInputObjectSchema.parse(persistedSetup.configuration),
      );
      const oauthBaseUrl = readOptionalTrimmed(
        persistedSetup.configuration.baseUrl,
      );

      log.info("[error-sources] completeOAuth:start", { sourceType });
      const oauthClientId =
        readOptionalTrimmed(payload.clientId) ??
        oauthConfigOverrides.oauthClientId;
      const oauthClientSecret =
        readOptionalTrimmed(payload.clientSecret) ??
        oauthConfigOverrides.oauthClientSecret;
      const oauthRedirectUri =
        readOptionalTrimmed(payload.redirectUri) ??
        oauthConfigOverrides.oauthRedirectUri;

      if (!hasMatchingErrorSourceConnector(connectorRuntime, connectorId, sourceType)) {
        throw new Error(
          `Error source connector "${connectorId}" does not match source type ${sourceType}`,
        );
      }

      const tokenResult = await oauthManager.completeOAuth(sourceType, {
        code,
        state,
        connectorId,
        clientId: oauthClientId,
        clientSecret: oauthClientSecret,
        redirectUri: oauthRedirectUri,
        baseUrl: oauthBaseUrl,
      });
      const sourceId = randomUUID();
      try {
        log.info("[error-sources] completeOAuth: token exchange succeeded");
        const accessToken = tokenResult.accessToken.trim();
        if (accessToken.length === 0) {
          throw new Error(`Failed to resolve ${sourceType} access token`);
        }

        let configuration = buildConnectorOAuthConfiguration({
          persistedSetup,
          oauthClientId,
          oauthClientSecret,
          oauthRedirectUri,
        });
        if (credentialsStore !== undefined) {
          const { clientSecret, configuration: storedConfiguration } = takeOAuthClientSecret(configuration);
          configuration = storedConfiguration;
          await credentialsStore.set(sourceId, {
            accessToken,
            refreshToken: tokenResult.refreshToken,
            clientSecret,
          });
        }
        const source = await sourcesRepository.create({
          id: sourceId,
          sourceType,
          name:
            payload.name ??
            connectorRuntime.getConnector(connectorId)?.name ??
            sourceType,
          additionalMetadata: mergeErrorSourceAdditionalMetadata(
            readPayloadRecord(payload.additionalMetadata),
            connectorId,
          ),
          accessTokenRef: credentialsStore === undefined ? accessToken : null,
          refreshTokenRef:
            credentialsStore === undefined ? tokenResult.refreshToken : null,
          expiresAt: tokenResult.expiresAt,
          grantedScopes: tokenResult.scopes,
          configuration,
          logLevelThreshold: payload.logLevelThreshold ?? "error",
          syncEnabled: payload.syncEnabled !== false,
          autoDiagnosisEnabled: payload.autoDiagnosisEnabled === true,
        });
        log.info("[error-sources] completeOAuth:success", {
          id: source.id,
          type: sourceType,
          connector: connectorId,
        });

        return {
          source: toRendererErrorSource(source),
          organizations: [],
          projects: [],
        };
      } catch (error) {
        log.error("[error-sources] completeOAuth:failed", error);
        await credentialsStore?.clear(sourceId).catch((clearError: unknown) => {
          log.warn("[error-sources] completeOAuth: could not clear the unused credentials", clearError);
        });
        throw error;
      }
    },

    "errorSources:testConnection": async (rawPayload: unknown) => {
      const payload = idPayloadSchema.parse(rawPayload);
      const sourceId = payload.id;
      log.info("[error-sources] testConnection:start", { sourceId });
      const storedSource = await sourcesRepository.findById(payload.id);
      let source: ErrorSource | null = null;
      if (storedSource !== null) {
        source = await resolveErrorSourceCredentials(storedSource, credentialsStore);
      }
      if (source === null)
        throw new Error(`Error source ${payload.id} not found`);
      const connectorId = readSourceConnectorId(source);
      const connector = connectorRuntime.getConnector(connectorId);

      if (connector?.metadata?.dataSource?.sourceType !== source.sourceType) {
        throw new Error(
          `Error source connector "${connectorId}" does not match source type ${source.sourceType}`,
        );
      }

      const auth = await buildConnectorAuthFromSource(source, connectorRuntime);
      const input = buildGenericConnectorQueryInput({ source, query: "*", limit: 1 });

      try {
        if (hasErrorSourceProviderAction(connector, "queryIssues")) {
          const result = await connectorRuntime.executeAction({
            connectorId,
            actionId: resolveErrorSourceProviderActionId({
              runtime: connectorRuntime,
              connectorId,
              sourceType: source.sourceType,
              action: "queryIssues",
            }),
            auth,
            input,
          });
          if (!result.ok) {
            throw new Error(result.summary);
          }
          const issueBatch = readConnectorIssueBatch(result.data);
          const issueCount =
            issueBatch?.issues.length ?? readConnectorIssueCount(result.data);
          return {
            success: true,
            provider: source.sourceType,
            organizationCount: readConfiguredOrganizationCount(
              source.configuration,
            ),
            projectCount: issueCount,
          };
        }

        if (hasErrorSourceProviderAction(connector, "searchAlerts")) {
          const result = await connectorRuntime.executeAction({
            connectorId,
            actionId: resolveErrorSourceProviderActionId({
              runtime: connectorRuntime,
              connectorId,
              sourceType: source.sourceType,
              action: "searchAlerts",
            }),
            auth,
            input,
          });
          if (!result.ok) {
            throw new Error(result.summary);
          }
          const issueCount = readConnectorIssueCount(result.data);
          return {
            success: true,
            provider: source.sourceType,
            organizationCount: readConfiguredOrganizationCount(
              source.configuration,
            ),
            projectCount: issueCount,
          };
        }

        if (hasErrorSourceProviderAction(connector, "listOrganizations")) {
          const result = await connectorRuntime.executeAction({
            connectorId,
            actionId: resolveErrorSourceProviderActionId({
              runtime: connectorRuntime,
              connectorId,
              sourceType: source.sourceType,
              action: "listOrganizations",
            }),
            auth,
            input: {},
          });
          if (!result.ok) {
            throw new Error(result.summary);
          }
          const organizations = readUnknownArray(result.data);
          return {
            success: true,
            provider: source.sourceType,
            organizationCount: organizations.length,
            projectCount: 0,
          };
        }
      } catch (error) {
        if (isMissingConnectorAuthError(error)) {
          log.info("[error-sources] testConnection:connector missing auth", {
            sourceId: source.id,
          });
          return {
            success: false,
            provider: source.sourceType,
            organizationCount: 0,
            projectCount: 0,
          };
        }

        throw error;
      }

      throw new Error(
        `Error source connector "${connectorId}" does not expose a connection test action`,
      );
    },

    "errorSources:triggerSync": async (rawPayload: unknown) => {
      const payload = triggerSyncPayloadSchema.parse(rawPayload);
      await syncRecovery;
      if (payload.id !== undefined && payload.id.length > 0) {
        log.info("[error-sources] triggerSync:start", { sourceId: payload.id });
        return syncService.syncSourceById(payload.id);
      }
      log.info("[error-sources] triggerSync:start all enabled sources");
      return syncService.syncAllEnabled();
    },
  };
}
