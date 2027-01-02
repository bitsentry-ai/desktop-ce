import type { JsonObject } from "../../shared/json";
import { z } from "zod";

import type { DesktopConnectorRuntimeService } from "../connectors";
import type { ErrorSourceType } from "./desktop-error-sources.types";
import type {
  DesktopOAuthAuthorizeInput,
  DesktopOAuthTokenExchangeInput,
  DesktopOAuthTokenResponse,
} from "./desktop-oauth-manager";
import { resolveErrorSourceProviderActionId } from "./desktop-connector-error-source-actions";

const oauthAuthorizeUrlResponseSchema = z.object({
  authUrl: z.url({ protocol: /^https$/ }),
});

const oauthTokenResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().optional(),
  expiresIn: z.number().optional(),
  scope: z.string().optional(),
});

export function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return undefined;
  }

  return normalized;
}

function readConnectorId(additionalMetadata: unknown): string | undefined {
  if (
    additionalMetadata === null ||
    additionalMetadata === undefined ||
    typeof additionalMetadata !== "object" ||
    Array.isArray(additionalMetadata)
  ) {
    return undefined;
  }

  return readOptionalString(
    (additionalMetadata as { connectorId?: unknown }).connectorId,
  );
}

function buildOAuthAuth(baseUrl: string | undefined) {
  const auth: JsonObject = {};
  const normalizedBaseUrl = readOptionalString(baseUrl);
  if (normalizedBaseUrl !== undefined) {
    auth.baseUrl = normalizedBaseUrl;
  }

  return auth;
}

function resolveErrorSourceConnectorId(input: {
  sourceType: ErrorSourceType;
  connectorId?: string;
  additionalMetadata?: unknown;
}): string {
  return (
    readOptionalString(input.connectorId) ??
    readConnectorId(input.additionalMetadata) ??
    input.sourceType
  );
}

export function resolveConnectorOAuthConfig(input: {
  runtime: Pick<DesktopConnectorRuntimeService, "getConnector">;
  sourceType: ErrorSourceType;
  connectorId?: string;
  additionalMetadata?: unknown;
}){
  const connectorId = resolveErrorSourceConnectorId(input);
  const connector = input.runtime.getConnector(connectorId);
  if (connector?.metadata?.dataSource?.sourceType !== input.sourceType) {
    return { connectorId };
  }

  return {
    connectorId,
    oauth: connector.metadata.dataSource.oauth,
  };
}

export async function buildConnectorAuthorizeUrl(input: {
  runtime: DesktopConnectorRuntimeService;
  sourceType: ErrorSourceType;
  connectorId: string;
  baseUrl?: string;
  authorize: DesktopOAuthAuthorizeInput;
}): Promise<string> {
  const result = await input.runtime.executeAction({
    connectorId: input.connectorId,
    actionId: resolveErrorSourceProviderActionId({
      runtime: input.runtime,
      connectorId: input.connectorId,
      sourceType: input.sourceType,
      action: "buildAuthorizeUrl",
    }),
    auth: buildOAuthAuth(input.baseUrl),
    input: {
      clientId: input.authorize.clientId,
      redirectUri: input.authorize.redirectUri,
      scopes: input.authorize.scopes,
      state: input.authorize.state,
      codeChallenge: input.authorize.codeChallenge,
    },
  });

  if (!result.ok) {
    throw new Error(result.summary);
  }

  return oauthAuthorizeUrlResponseSchema.parse(result.data).authUrl;
}

export async function exchangeConnectorCodeForToken(input: {
  runtime: DesktopConnectorRuntimeService;
  sourceType: ErrorSourceType;
  connectorId: string;
  baseUrl?: string;
  exchange: DesktopOAuthTokenExchangeInput;
}): Promise<DesktopOAuthTokenResponse> {
  const result = await input.runtime.executeAction({
    connectorId: input.connectorId,
    actionId: resolveErrorSourceProviderActionId({
      runtime: input.runtime,
      connectorId: input.connectorId,
      sourceType: input.sourceType,
      action: "exchangeCodeForToken",
    }),
    auth: buildOAuthAuth(input.baseUrl),
    input: {
      clientId: input.exchange.clientId,
      clientSecret: input.exchange.clientSecret,
      code: input.exchange.code,
      redirectUri: input.exchange.redirectUri,
      codeVerifier: input.exchange.codeVerifier,
    },
  });

  if (!result.ok) {
    throw new Error(result.summary);
  }

  return oauthTokenResponseSchema.parse(result.data);
}

export async function refreshConnectorAccessToken(input: {
  runtime: DesktopConnectorRuntimeService;
  sourceType: ErrorSourceType;
  connectorId: string;
  baseUrl?: string;
  refresh: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    signal?: AbortSignal;
  };
}): Promise<DesktopOAuthTokenResponse> {
  const result = await input.runtime.executeAction({
    connectorId: input.connectorId,
    actionId: resolveErrorSourceProviderActionId({
      runtime: input.runtime,
      connectorId: input.connectorId,
      sourceType: input.sourceType,
      action: "refreshToken",
    }),
    auth: buildOAuthAuth(input.baseUrl),
    input: {
      clientId: input.refresh.clientId,
      clientSecret: input.refresh.clientSecret,
      refreshToken: input.refresh.refreshToken,
    },
  }, { signal: input.refresh.signal });

  if (!result.ok) {
    throw new Error(result.summary);
  }

  return oauthTokenResponseSchema.parse(result.data);
}
