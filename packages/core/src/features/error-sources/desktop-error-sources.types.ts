import type { JsonInputObject, JsonObject } from "../../shared/json";
import { z } from "zod";
import {
  errorSourceTypeSchema,
  logLevelThresholdSchema,
} from "./error-sources.schemas";

export { errorSourceTypeSchema, logLevelThresholdSchema };

export const syncStatusSchema = z.enum([
  "pending",
  "in_progress",
  "success",
  "failed",
]);

export type SyncStatus = z.infer<typeof syncStatusSchema>;
export type LogLevelThreshold = z.infer<typeof logLevelThresholdSchema>;
export type ErrorSourceType = z.infer<typeof errorSourceTypeSchema>;

export interface ErrorSourceConfiguration {
  orgSlug?: string;
  orgName?: string;
  projectIds?: string[];
  projectSlugs?: string[];
  projectNames?: string[];
  baseUrl?: string;
  indexPatterns?: string[];
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthRedirectUri?: string;
}

export interface ErrorSource {
  id: string;
  sourceType: ErrorSourceType;
  name: string;
  accessTokenRef: string | null;
  refreshTokenRef: string | null;
  expiresAt: string | null;
  grantedScopes: string[];
  configuration: ErrorSourceConfiguration;
  logLevelThreshold: LogLevelThreshold;
  additionalMetadata: JsonObject | null;
  syncEnabled: boolean;
  autoDiagnosisEnabled: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: SyncStatus | null;
  lastSyncError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ErrorIssue = {
  id: string;
  sourceId: string;
  externalIssueId: string;
  externalShortId: string | null;
  title: string;
  culprit: string | null;
  type: string | null;
  metadata: JsonObject | null;
  projectIdentifier: string | null;
  level: string;
  status: string;
  isUnhandled: boolean | null;
  firstSeen: string;
  lastSeen: string;
  eventCount: number;
  userCount: number | null;
  tags: JsonObject | null;
  environment: string | null;
  release: string | null;
  platform: string | null;
  additionalMetadata: JsonObject | null;
  diagnosisStatus: string | null;
  diagnosisResult: JsonObject | null;
  createdAt: string;
  updatedAt: string;
}

export type ErrorEvent = {
  id: string;
  sourceId: string;
  issueId: string;
  externalEventId: string;
  timestamp: string;
  message: string | null;
  exceptionType: string | null;
  exceptionValue: string | null;
  exceptionMechanism: JsonObject | null;
  stacktrace: JsonObject | null;
  inAppFrames: Array<JsonObject> | null;
  tags: JsonObject | null;
  contexts: JsonObject | null;
  userContext: JsonObject | null;
  requestContext: JsonObject | null;
  environment: string | null;
  release: string | null;
  serverName: string | null;
  traceId: string | null;
  requestId: string | null;
  transactionName: string | null;
  additionalMetadata: JsonObject | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateErrorSourceInput {
  id?: string;
  sourceType: ErrorSourceType;
  name: string;
  logLevelThreshold?: LogLevelThreshold;
  additionalMetadata?: JsonInputObject | null;
  accessTokenRef?: string | null;
  refreshTokenRef?: string | null;
  expiresAt?: string | null;
  grantedScopes?: string[];
  configuration?: ErrorSourceConfiguration;
  syncEnabled?: boolean;
  autoDiagnosisEnabled?: boolean;
}

export interface UpdateErrorSourceInput {
  id: string;
  name?: string;
  additionalMetadata?: JsonInputObject | null;
  accessTokenRef?: string | null;
  refreshTokenRef?: string | null;
  expiresAt?: string | null;
  grantedScopes?: string[];
  configuration?: ErrorSourceConfiguration;
  logLevelThreshold?: LogLevelThreshold;
  syncEnabled?: boolean;
  autoDiagnosisEnabled?: boolean;
  lastSyncAt?: string | null;
  lastSyncStatus?: SyncStatus | null;
  lastSyncError?: string | null;
}

export interface ErrorIssueQuery {
  sourceId: string;
  status?: string;
  level?: string;
  projectIdentifier?: string;
  environment?: string;
  limit?: number;
  offset?: number;
}

export interface ErrorEventQuery {
  sourceId: string;
  issueId?: string;
  level?: string;
  search?: string;
  limit?: number;
  offset?: number;
}
