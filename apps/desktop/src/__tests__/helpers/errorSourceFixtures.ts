import type { ErrorSource } from "@bitsentry-ce/core/features/error-sources/desktop-error-sources.types";
import type { DesktopConnectorDescriptor } from "@bitsentry-ce/core/features/connectors";

export function createProviderAction(
  id: string,
): DesktopConnectorDescriptor["actions"][number] {
  return {
    id,
    title: id,
    description: `${id} action.`,
    riskLevel: "read",
    fields: [],
  };
}

export function makeSource(overrides: Partial<ErrorSource> = {}): ErrorSource {
  return {
    id: "source-sentry",
    sourceType: "sentry",
    name: "Jagad",
    accessTokenRef: "token",
    refreshTokenRef: null,
    expiresAt: null,
    grantedScopes: [],
    configuration: {
      orgSlug: "jagad",
      projectIds: ["4504367120777216"],
    },
    logLevelThreshold: "error",
    additionalMetadata: null,
    syncEnabled: true,
    autoDiagnosisEnabled: false,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastSyncError: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}
