import { spawn } from "child_process";
import type { DbClient } from "../desktop/desktop-database-client";
import { createHash, randomBytes } from "crypto";
import type { ErrorSourceType } from "./error-sources.schemas";
import type { DesktopConnectorRuntimeService } from "../connectors";
import { createDesktopNodeConnectorRuntimeService } from "../connectors/node";
import {
  buildConnectorAuthorizeUrl,
  exchangeConnectorCodeForToken,
  readOptionalString,
  resolveConnectorOAuthConfig,
} from "./desktop-connector-oauth-actions";
import { getNextGrantedScopes } from "./refresh-source-access-token";

export interface DesktopOAuthSettingsDatabase {
  setting: Pick<DbClient['setting'], 'upsert' | 'findUnique' | 'findMany' | 'delete'>;
}

export interface DesktopOAuthAuthorizeInput {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  codeChallenge: string;
}

export interface DesktopOAuthTokenExchangeInput {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  signal?: AbortSignal;
}

export interface DesktopOAuthTokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  scope?: string;
}

export interface InitiateOAuthInput {
  connectorId?: string;
  clientId?: string;
  redirectUri?: string;
  baseUrl?: string;
}

export interface CompleteOAuthInput {
  code: string;
  state: string;
  connectorId?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  baseUrl?: string;
}

export interface OAuthProviderConfig {
  envClientIdName: string;
  envClientSecretName: string;
  envRedirectUriName: string;
  defaultRedirectUri: string;
  scopes: string[];
  publicClient: boolean;
}

type PendingOauthState = {
  sourceType: ErrorSourceType;
  connectorId?: string;
  codeVerifier: string;
  createdAt: string;
  providerBaseUrl?: string;
};

const OAUTH_STATE_PREFIX = "errorSources.oauth.";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function toBase64Url(input: Buffer): string {
  const encoded = input
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return encoded.endsWith("=") ? encoded.replaceAll("=", "") : encoded;
}

function nowIso(): string {
  return new Date().toISOString();
}

function getRequiredEnv(name: string, sourceType: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value.length === 0) {
    throw new Error(`${name} is required for ${sourceType} OAuth`);
  }
  return value;
}

function readMissingOAuthProviderConfigKeys(
  config: Partial<OAuthProviderConfig>,
): string[] {
  const missing: string[] = [];

  if (typeof config.envClientIdName !== "string" || config.envClientIdName.trim().length === 0) {
    missing.push("envClientIdName");
  }
  if (typeof config.envClientSecretName !== "string" || config.envClientSecretName.trim().length === 0) {
    missing.push("envClientSecretName");
  }
  if (typeof config.envRedirectUriName !== "string" || config.envRedirectUriName.trim().length === 0) {
    missing.push("envRedirectUriName");
  }
  if (typeof config.defaultRedirectUri !== "string" || config.defaultRedirectUri.trim().length === 0) {
    missing.push("defaultRedirectUri");
  }
  if (!Array.isArray(config.scopes) || config.scopes.length === 0) {
    missing.push("scopes");
  }
  if (typeof config.publicClient !== "boolean") {
    missing.push("publicClient");
  }

  return missing;
}

function mergeOAuthProviderConfig(input: {
  sourceType: ErrorSourceType;
  connectorConfig?: Partial<OAuthProviderConfig>;
}): OAuthProviderConfig {
  if (input.connectorConfig === undefined) {
    throw new Error(
      `OAuth is not configured for source type: ${input.sourceType}`,
    );
  }

  const missingKeys = readMissingOAuthProviderConfigKeys(input.connectorConfig);
  if (missingKeys.length > 0) {
    throw new Error(
      `OAuth config for source type "${input.sourceType}" is incomplete. Missing: ${missingKeys.join(", ")}`,
    );
  }

  const config = input.connectorConfig as OAuthProviderConfig;
  return {
    envClientIdName: config.envClientIdName,
    envClientSecretName: config.envClientSecretName,
    envRedirectUriName: config.envRedirectUriName,
    defaultRedirectUri: config.defaultRedirectUri,
    scopes: config.scopes,
    publicClient: config.publicClient,
  };
}

function isExpired(createdAt: string): boolean {
  const createdAtMs = new Date(createdAt).getTime();
  if (!Number.isFinite(createdAtMs)) return true;
  return Date.now() - createdAtMs > OAUTH_STATE_TTL_MS;
}

function parsePendingOauthState(value: unknown): PendingOauthState {
  try {
    return JSON.parse(String(value)) as PendingOauthState;
  } catch {
    throw new Error("Corrupted OAuth state payload");
  }
}

function validatePendingOauthState(
  pending: PendingOauthState,
  sourceType: ErrorSourceType,
  requestedConnectorId: string | undefined,
): void {
  if (
    pending.sourceType !== sourceType ||
    (pending.connectorId !== undefined && pending.connectorId !== requestedConnectorId) ||
    pending.codeVerifier.length === 0
  ) {
    throw new Error("Invalid OAuth state payload");
  }
  if (isExpired(pending.createdAt)) {
    throw new Error("OAuth state expired. Please try again.");
  }
}

function resolveEnvClientSecret(
  sourceType: ErrorSourceType,
  config: OAuthProviderConfig,
): string {
  if (config.publicClient) {
    return process.env[config.envClientSecretName]?.trim() ?? "";
  }
  return getRequiredEnv(config.envClientSecretName, sourceType);
}

function resolveOAuthCredentials(
  sourceType: ErrorSourceType,
  input: CompleteOAuthInput,
  config: OAuthProviderConfig,
) {
  const clientId = input.clientId?.trim() || getRequiredEnv(config.envClientIdName, sourceType);
  const suppliedSecret = input.clientSecret?.trim() ?? "";
  const clientSecret = suppliedSecret.length > 0 ? suppliedSecret : resolveEnvClientSecret(sourceType, config);
  const redirectUri = input.redirectUri?.trim() ||
    process.env[config.envRedirectUriName]?.trim() || config.defaultRedirectUri;
  return { clientId, clientSecret, redirectUri };
}

type DesktopExternalUrlChild = {
  once(event: string, listener: () => void): void
  unref(): void
}

export type DesktopExternalUrlSpawn = (
  command: string,
  args: string[],
  options: { detached: true; stdio: "ignore"; windowsHide: true },
) => DesktopExternalUrlChild

type ElectronShellLike = {
  openExternal(url: string): Promise<void> | void;
};

async function tryGetElectronShell(): Promise<ElectronShellLike | null> {
  try {
    const electronPackageName = "electron";
    const electron: unknown = await import(electronPackageName);
    if (
      electron === null ||
      electron === undefined ||
      typeof electron !== "object" ||
      Array.isArray(electron)
    ) {
      return null;
    }

    const shell = (electron as { shell?: unknown }).shell;
    if (
      shell !== null &&
      shell !== undefined &&
      typeof shell === "object" &&
      typeof (shell as ElectronShellLike).openExternal === "function"
    ) {
      return shell as ElectronShellLike;
    }
  } catch {
    return null;
  }

  return null;
}

async function openExternalUrl(url: string, spawnProcess: DesktopExternalUrlSpawn = spawn): Promise<void> {
  const electronShell = await tryGetElectronShell();
  if (electronShell !== null) {
    await electronShell.openExternal(url);
    return;
  }

  let invocation = { command: "xdg-open", args: [url] };
  if (process.platform === "darwin") {
    invocation = { command: "open", args: [url] };
  } else if (process.platform === "win32") {
    invocation = { command: "cmd", args: ["/d", "/s", "/c", "start", "", url] };
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawnProcess(invocation.command, invocation.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });

    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

export interface DesktopOauthManagerBindings {
  OauthManagerService: new (
    db: DesktopOAuthSettingsDatabase,
    connectorRuntime?: DesktopConnectorRuntimeService,
    options?: DesktopOauthManagerOptions,
  ) => DesktopOauthManagerService;
}

export function createDesktopOauthManagerBindings(
  defaultRedirectUri?: string,
): DesktopOauthManagerBindings {
  class BoundDesktopOauthManagerService extends DesktopOauthManagerService {
    constructor(
      db: DesktopOAuthSettingsDatabase,
      connectorRuntime?: DesktopConnectorRuntimeService,
      options?: DesktopOauthManagerOptions,
    ) {
      super(db, connectorRuntime, { defaultRedirectUri, ...options });
    }
  }

  return {
    OauthManagerService: BoundDesktopOauthManagerService,
  };
}

type DesktopOauthManagerOptions = {
  defaultRedirectUri?: string;
  spawnProcess?: DesktopExternalUrlSpawn;
};

export class DesktopOauthManagerService {
  constructor(
    private readonly db: DesktopOAuthSettingsDatabase,
    private readonly connectorRuntime: DesktopConnectorRuntimeService = createDesktopNodeConnectorRuntimeService(),
    private readonly options: DesktopOauthManagerOptions = {},
  ) {}

  private getProviderConfig(
    sourceType: ErrorSourceType,
    connectorId?: string,
  ){
    const connectorConfig = resolveConnectorOAuthConfig({
      runtime: this.connectorRuntime,
      sourceType,
      connectorId,
    });

    const config = mergeOAuthProviderConfig({
      sourceType,
      connectorConfig: connectorConfig.oauth,
    });
    const defaultRedirectUri = this.options.defaultRedirectUri?.trim();
    let resolvedConfig = config;
    if (defaultRedirectUri !== undefined && defaultRedirectUri.length > 0) {
      resolvedConfig = { ...config, defaultRedirectUri };
    }

    return {
      connectorId: connectorConfig.connectorId,
      config: resolvedConfig,
    };
  }

  async initiateOAuth(
    sourceType: ErrorSourceType,
    input?: InitiateOAuthInput,
  ): Promise<{ state: string; authUrl: string; redirectUri: string }> {
    await this.pruneExpiredPendingStates();

    const connectorId = input?.connectorId?.trim() || undefined;
    const { config, connectorId: resolvedConnectorId } = this.getProviderConfig(
      sourceType,
      connectorId,
    );
    let clientId = input?.clientId?.trim() ?? "";
    if (clientId.length === 0) {
      clientId = getRequiredEnv(config.envClientIdName, sourceType);
    }
    let redirectUri = input?.redirectUri?.trim() ?? "";
    if (redirectUri.length === 0) {
      redirectUri = process.env[config.envRedirectUriName]?.trim() ?? "";
    }
    if (redirectUri.length === 0) {
      redirectUri = config.defaultRedirectUri;
    }

    const state = toBase64Url(randomBytes(24));
    const codeVerifier = toBase64Url(randomBytes(64));
    const codeChallenge = toBase64Url(
      createHash("sha256").update(codeVerifier).digest(),
    );

    const providerBaseUrl = readOptionalString(input?.baseUrl);
    const authUrl = await buildConnectorAuthorizeUrl({
      runtime: this.connectorRuntime,
      sourceType,
      connectorId: resolvedConnectorId,
      baseUrl: providerBaseUrl,
      authorize: {
        clientId,
        redirectUri,
        scopes: config.scopes,
        state,
        codeChallenge,
      },
    });

    const record: PendingOauthState = {
      sourceType,
      connectorId,
      codeVerifier,
      createdAt: nowIso(),
    };
    if (providerBaseUrl !== undefined) {
      record.providerBaseUrl = providerBaseUrl;
    }

    await this.db.setting.upsert({
      where: { key: `${OAUTH_STATE_PREFIX}${state}` },
      create: {
        key: `${OAUTH_STATE_PREFIX}${state}`,
        value: JSON.stringify(record),
        type: "json",
      },
      update: {
        value: JSON.stringify(record),
      },
    });

    await openExternalUrl(authUrl, this.options.spawnProcess);
    return { state, authUrl, redirectUri };
  }

  async completeOAuth(
    sourceType: ErrorSourceType,
    input: CompleteOAuthInput,
  ): Promise<{
    accessToken: string;
    refreshToken: string | null;
    expiresAt: string | null;
    scopes: string[];
  }> {
    const key = `${OAUTH_STATE_PREFIX}${input.state}`;
    const row = await this.db.setting.findUnique({ where: { key } });
    if (row === null) {
      throw new Error("Invalid or expired OAuth state");
    }

    try {
      const pending = parsePendingOauthState(row.value);
      const requestedConnectorId = input.connectorId?.trim() || undefined;
      validatePendingOauthState(pending, sourceType, requestedConnectorId);

      const effectiveConnectorId = pending.connectorId ?? requestedConnectorId;
      const { config, connectorId: resolvedConnectorId } = this.getProviderConfig(
        sourceType,
        effectiveConnectorId,
      );
      const pendingBaseUrl = pending.providerBaseUrl;
      const requestedBaseUrl = readOptionalString(input?.baseUrl);
      if (
        pendingBaseUrl !== undefined &&
        requestedBaseUrl !== undefined &&
        pendingBaseUrl !== requestedBaseUrl
      ) {
        throw new Error(
          "OAuth base URL changed between authorization and token exchange",
        );
      }
      const providerBaseUrl = pendingBaseUrl ?? requestedBaseUrl;
      const { clientId, clientSecret, redirectUri } = resolveOAuthCredentials(
        sourceType,
        input,
        config,
      );

      const tokens = await exchangeConnectorCodeForToken({
        runtime: this.connectorRuntime,
        sourceType,
        connectorId: resolvedConnectorId,
        baseUrl: providerBaseUrl,
        exchange: {
          clientId,
          clientSecret,
          code: input.code,
          redirectUri,
          codeVerifier: pending.codeVerifier,
        },
      });

      if (tokens.accessToken.length === 0) {
        throw new Error(
          `${sourceType} token exchange succeeded but returned empty access token`,
        );
      }

      let expiresAt: string | null = null;
      if (tokens.expiresIn !== undefined && Number.isFinite(tokens.expiresIn)) {
        expiresAt = new Date(
          Date.now() + tokens.expiresIn * 1000,
        ).toISOString();
      }

      return {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? null,
        expiresAt,
        scopes: getNextGrantedScopes([], tokens.scope),
      };
    } finally {
      await this.deletePendingState(key);
    }
  }

  private async pruneExpiredPendingStates(): Promise<void> {
    const states = await this.db.setting.findMany({
      where: {
        key: { startsWith: OAUTH_STATE_PREFIX },
      },
    });

    for (const state of states) {
      if (typeof state.key !== "string" || typeof state.value !== "string") {
        continue;
      }
      const key = state.key;
      if (!key.startsWith(OAUTH_STATE_PREFIX)) continue;
      const value = state.value;

      let shouldDelete = true;
      try {
        const parsed = JSON.parse(value) as PendingOauthState;
        if (typeof parsed.createdAt === "string") {
          shouldDelete = isExpired(parsed.createdAt);
        }
      } catch {
        shouldDelete = true;
      }

      if (shouldDelete) {
        await this.deletePendingState(key);
      }
    }
  }

  private async deletePendingState(key: string): Promise<void> {
    try {
      await this.db.setting.delete({ where: { key } });
    } catch {
      // best-effort cleanup for already-removed state
    }
  }
}
