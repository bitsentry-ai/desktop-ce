import type {
  ErrorSourceConfiguration,
  ErrorSourceType,
} from "./desktop-error-sources.types";
import type {
  OAuthProviderConfig,
} from "./desktop-oauth-manager";
import type { DesktopConnectorRuntimeService } from "../connectors";
import { createDesktopNodeConnectorRuntimeService } from "../connectors/node";
import {
  refreshConnectorAccessToken,
  resolveConnectorOAuthConfig,
} from "./desktop-connector-oauth-actions";
import type { ErrorSourceCredentials, ErrorSourceCredentialsStore } from "./resolve-error-source-credentials";
import { withSourceCredentialsLock } from "./withSourceCredentialsLock";

type RefreshOAuthProviderConfig = Pick<
  OAuthProviderConfig,
  "envClientIdName" | "envClientSecretName" | "publicClient"
>;

type ConnectorOAuthProviderConfigOverride = Partial<
  Pick<
    OAuthProviderConfig,
    "envClientIdName" | "envClientSecretName" | "publicClient"
  >
>;

function readOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const normalized = value.trim();
  if (normalized.length === 0) return null;

  return normalized;
}

function getRequiredEnv(name: string): string {
  const value = (process.env[name] ?? "").trim();
  if (value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function readMissingProviderConfigKeys(
  config: Partial<RefreshOAuthProviderConfig>,
): string[] {
  const missing: string[] = [];

  if (
    typeof config.envClientIdName !== "string" ||
    config.envClientIdName.trim().length === 0
  ) {
    missing.push("envClientIdName");
  }
  if (
    typeof config.envClientSecretName !== "string" ||
    config.envClientSecretName.trim().length === 0
  ) {
    missing.push("envClientSecretName");
  }
  if (typeof config.publicClient !== "boolean") {
    missing.push("publicClient");
  }

  return missing;
}

function mergeProviderConfig(input: {
  sourceType: ErrorSourceType;
  connectorOverride?: ConnectorOAuthProviderConfigOverride;
}): RefreshOAuthProviderConfig {
  if (input.connectorOverride === undefined) {
    throw new Error(
      `OAuth refresh is not configured for source type: ${input.sourceType}`,
    );
  }

  const merged: Partial<RefreshOAuthProviderConfig> = {
    ...input.connectorOverride,
  };
  const missingKeys = readMissingProviderConfigKeys(merged);
  if (missingKeys.length > 0) {
    throw new Error(
      `OAuth refresh config for source type "${input.sourceType}" is incomplete. Missing: ${missingKeys.join(", ")}`,
    );
  }

  return merged as RefreshOAuthProviderConfig;
}

function getConnectorProviderConfigOverride(
  source: Pick<DesktopOAuthSource, "sourceType" | "additionalMetadata">,
  connectorRuntime: Pick<DesktopConnectorRuntimeService, "getConnector">,
) {
  const connectorConfig = resolveConnectorOAuthConfig({
    runtime: connectorRuntime,
    sourceType: source.sourceType,
    additionalMetadata: source.additionalMetadata,
  });

  return {
    connectorId: connectorConfig.connectorId,
    oauth: connectorConfig.oauth,
  };
}

function getExpiresAtMs(expiresAt: string | null): number {
  if (expiresAt === null || expiresAt.length === 0) {
    return Number.NaN;
  }

  return new Date(expiresAt).getTime();
}

function getNextAccessToken(refreshedAccessToken: unknown): string {
  const accessToken = readOptionalString(refreshedAccessToken);
  if (accessToken === null) {
    throw new Error("Token refresh succeeded but no access token was returned");
  }

  return accessToken;
}

function getNextRefreshToken(
  currentRefreshToken: string | null,
  refreshedToken: unknown,
): string | null {
  const nextRefreshToken = readOptionalString(refreshedToken);
  if (nextRefreshToken !== null) {
    return nextRefreshToken;
  }

  return currentRefreshToken;
}

function getNextExpiresAt(
  currentExpiresAt: string | null,
  expiresIn: unknown,
): string | null {
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn)) {
    return new Date(Date.now() + expiresIn * 1000).toISOString();
  }

  return currentExpiresAt;
}

export function getNextGrantedScopes(
  currentScopes: string[],
  scope: unknown,
): string[] {
  const refreshedScope = readOptionalString(scope);
  if (refreshedScope === null) {
    return currentScopes;
  }

  return refreshedScope
    .split(/\s+/)
    .map((scopeValue) => scopeValue.trim())
    .filter((scopeValue) => scopeValue.length > 0);
}

function getClientSecret(
  config: RefreshOAuthProviderConfig,
  sourceConfigSecret: unknown,
): string {
  const configuredSecret = readOptionalString(sourceConfigSecret);
  if (configuredSecret !== null) {
    return configuredSecret;
  }

  if (config.publicClient) {
    return readOptionalString(process.env[config.envClientSecretName]) ?? "";
  }

  return getRequiredEnv(config.envClientSecretName);
}

export interface DesktopOAuthSource {
  id: string;
  name: string;
  sourceType: ErrorSourceType;
  accessTokenRef: string | null;
  refreshTokenRef: string | null;
  expiresAt: string | null;
  grantedScopes: string[];
  configuration?: ErrorSourceConfiguration;
  logLevelThreshold?: unknown;
  additionalMetadata?: unknown;
  syncEnabled?: unknown;
  autoDiagnosisEnabled?: unknown;
  lastSyncAt?: unknown;
  lastSyncStatus?: unknown;
  lastSyncError?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface DesktopOAuthSourcesRepository {
  update(args: {
    id: string;
    accessTokenRef: string | null;
    refreshTokenRef: string | null;
    expiresAt: string | null;
    grantedScopes: string[];
  }): Promise<DesktopOAuthSource | null>;
}

export interface RefreshAccessTokenInput<
  TSource extends DesktopOAuthSource = DesktopOAuthSource,
> {
  source: TSource;
  sourcesRepository: DesktopOAuthSourcesRepository;
  connectorRuntime?: DesktopConnectorRuntimeService;
  credentialsStore?: ErrorSourceCredentialsStore;
  signal?: AbortSignal;
}

/**
 * Module-level lock map keyed by `source.id`. A single error-source row can be
 * touched concurrently by the scheduled sync, an external-source runbook
 * query, and any future caller — and OAuth refresh tokens rotate one-time on
 * use. Without a shared lock, two callers that each see the same expiring
 * access token would each fire a refresh and only one of the new refresh
 * tokens would survive in storage, breaking the other path permanently.
 *
 * The lock lives at module scope (rather than on an instance) so all
 * services share the same in-flight refresh promise per source — the lock
 * spans `ErrorSourceSyncService` AND
 * `ExternalSourceRunbookQueryService`.
 */
const inflightRefreshes = new Map<string, Promise<string>>();

function resolveWithoutRefreshToken(
  source: DesktopOAuthSource,
  accessToken: string,
  isExpired: boolean,
): string {
  if (accessToken.length === 0) {
    throw new Error(
      `Source "${source.name}" is missing both access and refresh tokens`,
    );
  }
  if (isExpired) {
    // Returning a stale access token here would loop the caller into
    // permanent opaque 401s with no signal that re-authentication is
    // required. Surface the condition explicitly so the UI can prompt
    // the user to reconnect the source.
    throw new Error(
      `Source "${source.name}" has an expired access token and no refresh token; reconnect the source`,
    );
  }

  return accessToken;
}

/**
 * Resolve a usable access token for a source, refreshing via OAuth when the
 * stored token is expired or missing. Concurrent calls for the same
 * `source.id` collapse onto one in-flight refresh.
 */
export async function refreshSourceAccessToken<
  TSource extends DesktopOAuthSource,
>(input: RefreshAccessTokenInput<TSource>): Promise<string> {
  const { source } = input;
  const accessToken = readOptionalString(source.accessTokenRef) ?? "";

  const expiresAtMs = getExpiresAtMs(source.expiresAt);
  const isExpired =
    Number.isFinite(expiresAtMs) && expiresAtMs - Date.now() <= 60_000;

  if (accessToken.length > 0 && !isExpired) {
    return accessToken;
  }

  const refreshToken = readOptionalString(source.refreshTokenRef) ?? "";
  if (refreshToken.length === 0) {
    return resolveWithoutRefreshToken(source, accessToken, isExpired);
  }

  const inflight = inflightRefreshes.get(source.id);
  if (inflight !== undefined) {
    return inflight;
  }
  const promise = performTokenRefresh(input, refreshToken).finally(() => {
    inflightRefreshes.delete(source.id);
  });
  inflightRefreshes.set(source.id, promise);
  return promise;
}

async function performTokenRefresh<
  TSource extends DesktopOAuthSource,
>(
  input: RefreshAccessTokenInput<TSource>,
  refreshToken: string,
): Promise<string> {
  const { source, sourcesRepository, credentialsStore, signal } = input;
  const connectorRuntime =
    input.connectorRuntime ?? createDesktopNodeConnectorRuntimeService();
  const config = source.configuration ?? {};
  const connectorConfigOverride = getConnectorProviderConfigOverride(
    source,
    connectorRuntime,
  );
  const effectiveProviderConfig = mergeProviderConfig({
    sourceType: source.sourceType,
    connectorOverride: connectorConfigOverride.oauth,
  });
  const oauthClientId =
    readOptionalString(config.oauthClientId) ??
    getRequiredEnv(effectiveProviderConfig.envClientIdName);
  const stored = await withSourceCredentialsLock(source.id, async () => credentialsStore?.get(source.id));
  // The source was reconnected or deleted after the caller read it, so its refresh token belongs to the old login.
  if (stored !== undefined && stored.refreshToken !== refreshToken) return readChangedAccessToken(source, stored);
  const oauthClientSecret = getClientSecret(
    effectiveProviderConfig,
    // A row that could not move to the credentials store yet still has its secret here.
    stored?.clientSecret ?? config.oauthClientSecret,
  );

  const refreshed = await refreshConnectorAccessToken({
    runtime: connectorRuntime,
    sourceType: source.sourceType,
    connectorId: connectorConfigOverride.connectorId,
    baseUrl: readOptionalString(config.baseUrl) ?? undefined,
    refresh: {
      clientId: oauthClientId,
      clientSecret: oauthClientSecret,
      refreshToken,
      signal,
    },
  });
  const nextAccessToken = getNextAccessToken(refreshed.accessToken);
  const nextRefreshToken = getNextRefreshToken(
    source.refreshTokenRef,
    refreshed.refreshToken,
  );
  const saveRow = async (tokens: Pick<DesktopOAuthSource, "accessTokenRef" | "refreshTokenRef">): Promise<void> => {
    const updated = await sourcesRepository.update({
      id: source.id,
      ...tokens,
      expiresAt: getNextExpiresAt(source.expiresAt, refreshed.expiresIn),
      grantedScopes: getNextGrantedScopes(source.grantedScopes, refreshed.scope),
    });
    if (updated === null) {
      throw new Error(
        `Failed to persist refreshed tokens for source ${source.id}`,
      );
    }
  };

  if (credentialsStore === undefined || stored === undefined) {
    await saveRow({ accessTokenRef: nextAccessToken, refreshTokenRef: nextRefreshToken });
    return nextAccessToken;
  }
  return withSourceCredentialsLock(source.id, async () => {
    const current = await credentialsStore.get(source.id);
    // The same can happen while the provider answers.
    if (!isSameLogin(current, stored)) return readChangedAccessToken(source, current);
    await credentialsStore.set(source.id, {
      accessToken: nextAccessToken,
      refreshToken: nextRefreshToken,
      clientSecret: current.clientSecret,
    });
    await saveRow({ accessTokenRef: null, refreshTokenRef: null });
    return nextAccessToken;
  });
}

function readChangedAccessToken(source: DesktopOAuthSource, current: ErrorSourceCredentials): string {
  if (current.accessToken === null) {
    throw new Error(`The login of source "${source.name}" was changed or removed during the token refresh`);
  }
  return current.accessToken;
}

function isSameLogin(left: ErrorSourceCredentials, right: ErrorSourceCredentials): boolean {
  return left.accessToken === right.accessToken && left.refreshToken === right.refreshToken;
}
