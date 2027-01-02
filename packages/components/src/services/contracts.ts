import type { JsonObject } from '../json.types'
import type { ConnectorConnection, ConnectorConnectionInput } from "@bitsentry-ce/core/features/connectors";
import type { McpAccessClientPort } from "../settings/mcp-access-client";
import type { McpServersClientPort } from "../settings/mcp-servers-client";
import type {
  AccessLevel,
  AgentEventPayload,
  AgentSnapshotReply,
  AgentThreadTokenUsage,
  ComposerTextAttachmentMimeType,
  InteractionMode,
} from "../chat/types";
import type { AgentChatAttachment, SandboxTokenBudgetMetadata } from "@bitsentry-ce/core/features/agent-runtime";
import type {
  GeneralSettingsDto,
  SecurityPolicyDto,
  User,
} from "../types/api.types";
import { z } from "zod";

export interface StateHistoryItem {
  fromState: string | null;
  toState: string;
  transitionedAt: string;
  metadata?: JsonObject;
}

export interface DiagnosisRecord {
  id: number;
  telemetry_entry_id?: number;
  source_category: string;
  source_kind: string;
  source_table_name: string;
  source_field_name: string;
  source_key_value: string;
  log_level: "infrastructure" | "application" | "unknown";
  severity: "critical" | "high" | "medium" | "low" | "info" | "unknown";
  category: string;
  category_confidence?: number;
  description?: string;
  environment?: string;
  source_metadata?: JsonObject;
  normalized_data?: JsonObject;
  state_history: StateHistoryItem[];
  state_texts: string;
  created_at: string;
  updated_at: string;
  rule_description?: string;
  agent_name?: string;
  rule_level?: number;
}

export interface DiagnosisResultsResponse {
  records: DiagnosisRecord[];
  total_count: number;
}

export interface DiagnosisQuery {
  record_ids?: string;
  telemetry_entry_id?: number;
  status?: string;
  source_category?: string;
  log_level?: "infrastructure" | "application" | "unknown";
  severity?: "critical" | "high" | "medium" | "low" | "info" | "unknown";
  limit?: number;
}

export interface DiagnosisFilterOptions {
  // Legacy local filter key kept for compatibility with older clients.
  agent_name?: string;
  // Preferred local filter key for diagnosis list environment search.
  environment?: string;
  date_from?: string;
  date_to?: string;
  sort_by: "id" | "status" | "created_at";
  sort_order: "asc" | "desc";
}

export interface PasskeyRecord {
  id: string;
  credentialId?: string;
  deviceName: string | null;
  transports?: string[];
  createdAt: string;
  lastUsedAt?: string;
  isActive: boolean;
}

export interface PasskeysResponse {
  passkeys: PasskeyRecord[];
  total: number;
  active: number;
}

export interface TotpEnableInput {
  token: string;
  secret: string;
}

export interface TotpEnableResponse {
  verified: boolean;
  message?: string;
}

export interface TotpStatusResponse {
  enabled: boolean;
  hasBackupCodes: boolean;
  remainingBackupCodes: number;
}

export interface PasskeyRegistrationOptionsResponse {
  registrationOptions: unknown;
  challengeId: string;
}

export interface PasskeyRegistrationVerifyInput {
  challengeId: string;
  response: unknown;
  deviceName: string;
}

export interface PasskeyRegistrationVerifyResponse {
  success: boolean;
  message?: string;
}

export interface PasskeyAuthenticationCredentialDescriptor {
  id: string;
  type: "public-key";
  transports?: Array<"ble" | "internal" | "nfc" | "usb">;
}

export interface PasskeyAuthenticationOptions {
  challenge: string;
  allowCredentials: PasskeyAuthenticationCredentialDescriptor[];
  userVerification: "required" | "preferred" | "discouraged";
  rpId: string;
  timeout?: number;
}

export interface PasskeyAuthenticationOptionsResponse {
  authenticationOptions?: PasskeyAuthenticationOptions;
  challengeId?: string;
  message?: string;
}

export interface PasskeyAuthenticationVerifyInput {
  challengeId: string;
  response: unknown;
}

export interface CurrentUser extends User {
  totpEnabled?: boolean;
  emailOtpEnabled?: boolean;
  passkeyEnabled?: boolean;
}

export interface PasskeyAuthenticationVerifyResponse {
  success: boolean;
  message: string;
  token?: string;
  user?: CurrentUser;
}

export interface TotpFor2FAVerifyResponse {
  success?: boolean;
  verified?: boolean;
  token?: string;
  refreshToken?: string;
  rememberMeExpiryHours?: number;
  user?: CurrentUser;
  message?: string;
}

export interface SystemSettingsView extends GeneralSettingsDto {
  systemTimezone?: string;
}

export interface AuthSessionState {
  user: CurrentUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
}

export interface DiagnosisServicePort {
  getDiagnosisResults(
    params?: DiagnosisQuery,
  ): Promise<DiagnosisResultsResponse>;
}

export interface SettingsServicePort {
  getSystemSettings(): Promise<SystemSettingsView>;
  getSecuritySettings(): Promise<SecurityPolicyDto>;
  updateSystemSettings(
    data: Partial<GeneralSettingsDto>,
  ): Promise<GeneralSettingsDto>;
  updateSecuritySettings(
    data: Partial<SecurityPolicyDto>,
  ): Promise<SecurityPolicyDto>;
}

export interface AuthServicePort {
  getCurrentUser(): Promise<CurrentUser | null>;
  verifyTotpFor2FA(input: { token: string; tempToken: string }): Promise<TotpFor2FAVerifyResponse>;
  enableTotp(input: TotpEnableInput): Promise<TotpEnableResponse>;
  getTotpStatus(): Promise<TotpStatusResponse>;
  generatePasskeyRegistrationOptions(input: {
    deviceName: string;
  }): Promise<PasskeyRegistrationOptionsResponse>;
  verifyPasskeyRegistration(
    input: PasskeyRegistrationVerifyInput,
  ): Promise<PasskeyRegistrationVerifyResponse>;
  generatePasskeyAuthenticationOptions(input: {
    email?: string;
  }): Promise<PasskeyAuthenticationOptionsResponse>;
  verifyPasskeyAuthentication(
    input: PasskeyAuthenticationVerifyInput,
  ): Promise<PasskeyAuthenticationVerifyResponse>;
  getPasskeys(): Promise<PasskeysResponse>;
  deletePasskey(input: {
    id: string;
  }): Promise<{ success?: boolean; message?: string }>;
}

export interface RuntimeServicePort {
  getAuthSession(): AuthSessionState;
  logout(): Promise<void> | void;
  navigate(path: string): void;
  getConnectionStatus(): boolean;
}
export const logLevelThresholdSchema = z.enum([
  "error",
  "warning",
  "info",
  "debug",
]);

export type LogLevelThreshold = z.infer<typeof logLevelThresholdSchema>;

export interface ErrorSourceRow {
  id: string;
  connectorId?: string;
  sourceType: string;
  name: string;
  syncEnabled: boolean;
  autoDiagnosisEnabled: boolean;
  logLevelThreshold: LogLevelThreshold;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  configuration?: JsonObject;
}

export interface CreateErrorSourceInput {
  connectorId: string;
  sourceType: string;
  name: string;
  setupValues?: JsonObject;
  logLevelThreshold: LogLevelThreshold;
  syncEnabled: boolean;
  autoDiagnosisEnabled: boolean;
}

export interface UpdateErrorSourceInput {
  id: string;
  name?: string;
  setupValues?: JsonObject;
  logLevelThreshold?: LogLevelThreshold;
  syncEnabled?: boolean;
  autoDiagnosisEnabled?: boolean;
}

export interface ErrorSourceSyncResult {
  sourceId: string;
  syncedIssues: number;
  syncedEvents: number;
  error?: string;
}

export interface ErrorSourcesServicePort {
  getAll(): Promise<ErrorSourceRow[]>;
  create(input: CreateErrorSourceInput): Promise<ErrorSourceRow>;
  update(input: UpdateErrorSourceInput): Promise<void>;
  delete(id: string): Promise<void>;
  sync(
    id: string,
    options: { logLevelThreshold: LogLevelThreshold; syncEnabled: boolean },
  ): Promise<ErrorSourceSyncResult>;
}
export const connectorFieldTypeSchema = z.enum([
  "string",
  "number",
  "boolean",
  "json",
  "string_array",
]);

export type ConnectorFieldType =
  z.infer<typeof connectorFieldTypeSchema>;

export interface ConnectorFieldDefinition {
  key: string;
  label: string;
  description?: string;
  placeholder?: string;
  type: ConnectorFieldType;
  required: boolean;
  secret?: boolean;
  defaultValue?: unknown;
  enumValues?: string[];
}

export interface ConnectorActionDefinition {
  id: string;
  title: string;
  description: string;
  riskLevel: "read" | "write";
  fields: ConnectorFieldDefinition[];
  referencePath?: string;
}

export interface ConnectorDataSourceMetadata {
  sourceType: string;
  setupFields: ConnectorDataSourceSetupField[];
  oauth?: {
    envClientIdName?: string;
    envClientSecretName?: string;
    envRedirectUriName?: string;
    defaultRedirectUri?: string;
    scopes?: string[];
    publicClient?: boolean;
  };
}
export const connectorDataSourceSetupFieldControlSchema = z.enum([
  "text",
  "password",
  "multiline_list",
  "select",
]);

export type ConnectorDataSourceSetupFieldControl =
  z.infer<typeof connectorDataSourceSetupFieldControlSchema>;

export interface ConnectorDataSourceSetupField {
  key: string;
  label: string;
  placeholder?: string;
  description?: string;
  required: boolean;
  control: ConnectorDataSourceSetupFieldControl;
  defaultValue?: string;
  options?: Array<{ label: string; value: string }>;
}

export interface ConnectorDescriptorMetadata {
  persistence?: import("@bitsentry-ce/core/features/connectors").DesktopConnectorPersistence;
  dataSource?: ConnectorDataSourceMetadata;
}

export interface ConnectorDescriptor {
  id: string;
  name: string;
  version: string;
  description: string;
  referenceRepositoryPath?: string;
  metadata?: ConnectorDescriptorMetadata;
  auth: {
    fields: ConnectorFieldDefinition[];
    /** Alternative credential sets, any one of which is enough (for example a token, or a username and password). */
    requiredSets?: string[][];
  };
  actions: ConnectorActionDefinition[];
}

export interface ConnectorActionExecutionResult {
  connectorId: string;
  actionId: string;
  ok: boolean;
  status: number;
  summary: string;
  data?: unknown;
}

export type ConnectorStoredAuthRecord = JsonObject;

export interface AvailableConnector {
  name: string;
  artifactUrl: string;
  description?: string;
  installed: boolean;
}

export interface ConnectorInstallSummary {
  connectorId: string;
  installedPath: string;
  name?: string;
}
export const connectorActionModeSchema = z.enum([
  "allow",
  "approve",
  "restricted",
  "deny",
]);

export type ConnectorActionMode = z.infer<typeof connectorActionModeSchema>;
export interface ConnectorActionPolicy {
  actionId: string;
  label?: string;
  riskLevel: "read" | "write";
  mode: ConnectorActionMode;
  approverUserIds: number[];
  hardDenied: boolean;
}
export interface DesktopMutationAcknowledgement { ok: true }
export interface ConnectorActionPoliciesPort {
  canEdit: boolean;
  list(connectionId: string): Promise<ConnectorActionPolicy[]>;
  save(input: { connectionId: string; actionId: string; mode: ConnectorActionMode; approverUserIds: number[] }): Promise<DesktopMutationAcknowledgement>;
  listUsers?(): Promise<{ id: number; name?: string; email?: string }[]>;
}
export type ConnectorOperationWithPolicy = import("@bitsentry-ce/core/features/connectors").ConnectorOperation & {
  requiredApproval?: { mode: ConnectorActionMode; approverUserIds: number[] };
};

export interface ConnectorsServicePort {
  actionPolicies?: ConnectorActionPoliciesPort;
  currentUserId?: number;
  refreshResource?(resource: import("@bitsentry-ce/core/features/connectors").LinkedResourceInput): Promise<void>;
  selectResource?(resource: import("@bitsentry-ce/core/features/connectors").ConnectorResource, selected: boolean): Promise<void>;
  renewOperation?(threadId: string, id: string): Promise<void>;
  reconcileOperation?(threadId: string, id: string, applied: boolean, confirmed: boolean, externalId?: string): Promise<void>;
  listResources?(threadId: string): Promise<import("@bitsentry-ce/core/features/connectors").ConnectorResource[]>;
  listOperations?(threadId: string): Promise<ConnectorOperationWithPolicy[]>;
  approveOperation?(threadId: string, id: string, closeRequested: boolean, approvalReference?: string): Promise<void>;
  cancelOperation?(threadId: string, id: string): Promise<void>;
  /** The conversation's newest customer report intake, or null. */
  getCustomerReportIntake?(threadId: string): Promise<import('@bitsentry-ce/core/features/connectors').CustomerReportIntake | null>;
  /** Applies one answer; the same client request ID applies once. A complete intake returns its saved report. */
  answerCustomerReportIntake?(input: import('@bitsentry-ce/core/features/connectors').CustomerReportIntakeAnswerInput): Promise<import('@bitsentry-ce/core/features/connectors').CustomerReportIntakeResult>;
  dismissCustomerReportIntake?(input: import('@bitsentry-ce/core/features/connectors').CustomerReportIntakeDismissInput): Promise<import('@bitsentry-ce/core/features/connectors').CustomerReportIntake>;
  listConnections?(): Promise<ConnectorConnection[]>;
  saveConnection?(input: ConnectorConnectionInput): Promise<void>;
  removeConnection?(id: string): Promise<void>;
  list(): Promise<ConnectorDescriptor[]>;
  get(connectorId: string): Promise<ConnectorDescriptor | null>;
  listAvailable(): Promise<{ indexUrl: string; data: AvailableConnector[] }>;
  installFromIndex(name: string): Promise<ConnectorInstallSummary>;
  installFromArtifact(artifactBase64: string): Promise<ConnectorInstallSummary>;
  /** Installed connectors that could not be loaded, and why. Hosts without local connector files leave these two out. */
  listDamaged?(): Promise<{ id: string; reason: string }[]>;
  removeDamaged?(connectorId: string): Promise<void>;
  getStoredAuth(connectorId: string): Promise<ConnectorStoredAuthRecord>;
  updateStoredAuth(
    connectorId: string,
    auth: ConnectorStoredAuthRecord,
  ): Promise<ConnectorStoredAuthRecord>;
  clearStoredAuth(connectorId: string): Promise<void>;
  execute(input: {
    connectorId: string;
    actionId: string;
    auth?: JsonObject;
    input?: JsonObject;
  }): Promise<ConnectorActionExecutionResult>;
}
export const runbookActionTypeSchema = z.enum([
  "shell",
  "llm",
  "http",
  "connector",
  "external_source",
  "telemetry_existing_entry",
  "data_source_query",
  "telemetry_ingest",
  "diagnosis",
]);

export type RunbookActionType =
  z.infer<typeof runbookActionTypeSchema>;
export const runbookHttpMethodSchema = z.enum([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);
export type RunbookHttpMethod = z.infer<typeof runbookHttpMethodSchema>;
export const runbookLlmProviderKeySchema = z.enum([
  "groq",
  "kilocode",
  "openai",
  "openai_compatible",
  "anthropic",
  "gemini",
  "openrouter",
  "claude_code",
  "codex",
  "opencode",
  "antigravity",
  "cursor",
]);
export type RunbookLlmProviderKey =
  z.infer<typeof runbookLlmProviderKeySchema>;

export interface RunbookHttpHeader {
  key: string;
  value: string;
}

export interface RunbookActionParameter {
  id: string;
  key: string;
  label?: string;
  description?: string;
  defaultValue?: string;
  required?: boolean;
  secure?: boolean;
  raw?: boolean;
}

export interface LogFilterConfig {
  type?: "regex";
  pattern: string;
  flags?: string;
  multiline?: boolean;
  match?: "first" | "all";
  maxMatches?: number;
}

export interface TelemetryNeedOption {
  id: string;
  label: string;
  description?: string;
}
export const runbookTriggerSurfaceSchema = z.enum([
  "runbooks",
  "incident_detail",
  "incident_workspace",
  "diagnosis",
]);

export type RunbookTriggerSurface =
  z.infer<typeof runbookTriggerSurfaceSchema>;

export interface RunbookTriggerContext {
  needId?: string;
  needLabel?: string;
  sourceId?: string;
  sourceName?: string;
  sourceType?: string;
  entrypoint: RunbookTriggerSurface;
  incidentThreadId?: string;
}

export interface TelemetryActionConfig {
  stage?: "diagnose" | "verify" | "recommend";
  needId?: string;
  needLabel?: string;
  sourceId?: string;
  sourceType?: string;
  sourceName?: string;
  queryMode?: "search" | "collector";
  queryLimit?: number;
  queryText?: string;
  collectionDate?: string;
  include?: string;
  exclude?: string;
  indexPattern?: string;
  telemetryEntryIds?: number[];
  diagnosisEntryIds?: number[];
  llmProviderKey?: RunbookLlmProviderKey;
  llmModel?: string;
  entrypoint?: RunbookTriggerSurface;
}

export type RunbookParameterValues = Record<string, string>;

export interface RunbookActionRecord {
  id: string;
  type: RunbookActionType;
  title: string;
  command?: string;
  prompt?: string;
  llmProviderKey?: RunbookLlmProviderKey;
  llmModel?: string;
  url?: string;
  method?: RunbookHttpMethod;
  headers?: RunbookHttpHeader[];
  body?: string;
  connectorId?: string;
  connectorActionId?: string;
  connectorInput?: string;
  connectorAuth?: string;
  query?: string;
  sourceId?: string;
  parameters?: RunbookActionParameter[];
  logFilter?: LogFilterConfig;
  telemetryConfig?: TelemetryActionConfig;
}

export interface RunbookRecord {
  id: string;
  title: string;
  description: string;
  idleTimeout?: number;
  revisionNumber: number;
  actions: RunbookActionRecord[];
  createdAt: string;
  updatedAt: string;
}
export const runbookAuthoringProposalStatusSchema = z.enum([
  "pending_approval",
  "approved",
  "rejected",
  "revision_requested",
]);

export type RunbookAuthoringProposalStatus =
  z.infer<typeof runbookAuthoringProposalStatusSchema>;
export const runbookAuthoringProposalKindSchema = z.enum([
  "edit_existing_runbook",
  "create_new_runbook",
]);

export type RunbookAuthoringProposalKind =
  z.infer<typeof runbookAuthoringProposalKindSchema>;

export interface RunbookAuthoringProposalReview {
  status: RunbookAuthoringProposalStatus;
  approvalRequired: boolean;
  saved: boolean;
  /**
   * Dashboard only, once saved: whether the saved runbook may run now, or is a draft that waits for revision review.
   * Desktop has no revision review and leaves it out.
   */
  savedAs?: "runnable" | "draft";
  proposalId: string;
  artifactId: string;
  artifactVersion: number;
  parentProposalId?: string;
  restoredFromProposalId?: string;
  isLatest: boolean;
  kind: RunbookAuthoringProposalKind;
  incidentThreadId?: string;
  targetRunbookId?: string;
  targetRevisionNumber?: number;
  supportsOperationApproval: boolean;
  proposedRunbook: {
    id: string;
    title: string;
    description: string;
    revisionNumber: number;
    actionCount: number;
    actions: Array<{
      id: string;
      type: string;
      title: string;
      raw?: boolean;
    }>;
  };
  validation: {
    valid: boolean;
    errors: string[];
    warnings: string[];
  };
  operationDiffs: Array<{
    operationId: string;
    type: string;
    rationale: string;
    riskLabels: string[];
    before: unknown;
    after: unknown;
  }>;
  nextStep: string;
}

export interface RunbookAuthoringProposalDecisionResult {
  proposal: RunbookAuthoringProposalReview;
  savedRunbook?: RunbookRecord;
  approvedOperationIds?: string[];
  reason?: string;
  requestedEdit?: string;
}

export interface RunbookContextV1 {
  format: "bitsentry.runbook.context";
  version: 1;
  runbook: {
    id: string;
    title: string;
    description: string;
    revisionNumber: number;
    updatedAt: string;
    actionCount: number;
  };
  summary: {
    purposeText: string;
    actionTypeCounts: Record<RunbookActionType, number>;
    orderedActionTitles: string[];
  };
  globalReferences?: Array<{
    key: string;
    secure?: boolean;
    description?: string;
  }>;
  actions: Array<{
    id: string;
    order: number;
    type: RunbookActionType;
    title: string;
    payload: {
      command?: string;
      prompt?: string;
      llmProviderKey?: RunbookLlmProviderKey;
      llmModel?: string;
      url?: string;
      method?: RunbookHttpMethod;
      headers?: RunbookHttpHeader[];
      body?: string;
      query?: string;
      sourceId?: string;
      parameters?: RunbookActionParameter[];
      logFilter?: LogFilterConfig;
      telemetryConfig?: TelemetryActionConfig;
    };
  }>;
  executionContext?: RunbookTriggerContext;
}
export const runbookExecutionStatusSchema = z.enum([
  "awaiting_approval",
  "awaiting_review",
  "queued",
  "pending",
  "running",
  "claim_expired",
  "completed",
  "failed",
  "cancelled",
]);

export type RunbookExecutionStatus =
  z.infer<typeof runbookExecutionStatusSchema>;
export const runbookExecutionSourceSchema = z.enum([
  "manual",
  "agent",
]);
export type RunbookExecutionSource = z.infer<typeof runbookExecutionSourceSchema>;
export const runbookExecutionCompletionReasonSchema = z.enum([
  "success",
  "step_failed",
  "user_cancelled",
  "idle_timeout",
  "app_shutdown",
  "lease_expired",
  "review_expired",
]);
export type RunbookExecutionCompletionReason =
  z.infer<typeof runbookExecutionCompletionReasonSchema>;
export const runbookExecutionStepStatusSchema = z.enum([
  "awaiting_approval",
  "skipped",
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

export type RunbookExecutionStepStatus =
  z.infer<typeof runbookExecutionStepStatusSchema>;

export interface RunbookExecutionStepRecord {
  actionId: string;
  order: number;
  type: RunbookActionType;
  title: string;
  status: RunbookExecutionStepStatus;
  input?: JsonObject;
  startedAt?: string;
  completedAt?: string;
  output?: string;
  error?: string;
  exitCode?: number;
  statusCode?: number;
  streamDeltas?: Array<{
    timestamp: string;
    text: string;
    kind?: "text" | "command_output";
  }>;
  metadata?: JsonObject;
  structuredOutput?: JsonObject;
}

export type GlobalVariableScope =
  | { product: "bitsentry-desktop"; owner: "local_app" }
  | { product: "dashboard"; owner: "user"; userId: string };

export interface GlobalVariable {
  id: string;
  key: string;
  value?: string;
  valueRef?: string;
  description?: string;
  secure?: boolean;
  scope: GlobalVariableScope;
  createdAt: string;
  updatedAt: string;
}

export interface GlobalVariableInput {
  key: string;
  value?: string;
  valueRef?: string;
  description?: string;
  secure?: boolean;
}

export interface GlobalVariablePatch {
  key?: string;
  value?: string;
  valueRef?: string;
  description?: string;
  secure?: boolean;
}

export interface GlobalVariablesServicePort {
  list(): Promise<GlobalVariable[]>;
  create(input: GlobalVariableInput): Promise<GlobalVariable>;
  update(
    id: string,
    patch: GlobalVariablePatch,
  ): Promise<GlobalVariable | null>;
  delete(id: string): Promise<{ deleted: boolean }>;
}

export interface RunbookExportedBy {
  product: "bitsentry-desktop" | "dashboard";
  runtime: "desktop" | "backend";
  appVersion?: string;
}

export interface ExportedRunbookActionV1 {
  id?: string;
  type: RunbookActionType;
  title: string;
  command?: string;
  prompt?: string;
  llmProviderKey?: RunbookLlmProviderKey;
  llmModel?: string;
  url?: string;
  method?: RunbookHttpMethod;
  headers?: RunbookHttpHeader[];
  body?: string;
  query?: string;
  sourceId?: string;
  parameters?: RunbookActionParameter[];
  timeout?: number;
  logFilter?: LogFilterConfig;
  telemetryConfig?: TelemetryActionConfig;
}

export interface ExportedRunbookV1 {
  id?: string;
  title: string;
  description?: string;
  idleTimeout?: number;
  revisionNumber?: number;
  actions: ExportedRunbookActionV1[];
  tags?: string[];
}

export interface ExportedGlobalVariableV1 {
  key: string;
  value?: string;
  description?: string;
  secure?: boolean;
  redacted?: boolean;
}

export interface RunbookExportArtifactV1 {
  format: "bitsentry.runbooks.export";
  version: 1;
  exportedAt: string;
  exportedBy?: RunbookExportedBy;
  runbooks: ExportedRunbookV1[];
  globals?: ExportedGlobalVariableV1[];
}

export interface RunbookImportOptions {
  conflictPolicy?: "duplicate" | "skip" | "overwrite";
  preserveIds?: boolean;
  includeGlobals?: boolean;
  dryRun?: boolean;
}

export interface RunbookImportResult {
  title: string;
  status: "imported" | "skipped" | "failed";
  runbookId?: string;
  runbookRevisionNumber?: number;
  reason?: string;
  warnings?: string[];
}

export interface RunbookImportSummary {
  imported: number;
  skipped: number;
  failed: number;
  warnings: string[];
  results: RunbookImportResult[];
}

export interface RunbookExecutionRecord {
  executionId: string;
  runbookId: string;
  incidentThreadId?: string | null;
  runbookTitle: string;
  status: RunbookExecutionStatus;
  snapshotVersion?: number;
  startedAt: string;
  completedAt?: string;
  completionReason?: RunbookExecutionCompletionReason;
  idleTimeoutMinutes?: number;
  lastActivityAt?: string;
  parameterValues?: RunbookParameterValues;
  source?: RunbookExecutionSource;
  triggerContext?: RunbookTriggerContext;
  steps: RunbookExecutionStepRecord[];
}

export interface RunbookExecutionSummaryRecord {
  executionId: string;
  runbookId: string;
  incidentThreadId?: string | null;
  runbookTitle: string;
  status: RunbookExecutionStatus;
  snapshotVersion?: number;
  startedAt: string;
  completedAt?: string;
  completionReason?: RunbookExecutionCompletionReason;
  idleTimeoutMinutes?: number;
  lastActivityAt?: string;
  stepCount: number;
  completedStepCount: number;
  source?: RunbookExecutionSource;
  triggerContext?: RunbookTriggerContext;
  currentActionLabel?: string;
  providerUsed?: RunbookLlmProviderKey;
  modelUsed?: string;
  failureReason?: string;
  telemetryEntryIds?: number[];
  diagnosisEntryIds?: number[];
}

export interface RunbookResultRecord {
  id: string;
  executionId?: string;
  runbookId: string;
  incidentThreadId?: string;
  runbookTitle: string;
  runbookRevisionNumber?: number;
  runbookContextJson?: string;
  status: RunbookExecutionStatus;
  startedAt: string;
  completedAt?: string;
  completionReason?: RunbookExecutionCompletionReason;
}

export interface RunbooksServicePort {
  list(): Promise<RunbookRecord[]>;
  get(id: string): Promise<RunbookRecord | null>;
  create(input: {
    title: string;
    description: string;
    idleTimeout?: number;
    actions?: Omit<RunbookActionRecord, "id">[];
  }): Promise<RunbookRecord>;
  updateMetadata(
    id: string,
    metadata: { title?: string; description?: string; idleTimeout?: number },
  ): Promise<RunbookRecord | null>;
  updateActions(
    id: string,
    actions: Omit<RunbookActionRecord, "id">[],
  ): Promise<RunbookRecord | null>;
  saveAction(
    id: string,
    action: RunbookActionRecord,
    sortOrder?: number,
  ): Promise<RunbookRecord | null>;
  deleteAction(id: string, actionId: string): Promise<RunbookRecord | null>;
  reorderActions(
    id: string,
    actionIdsInOrder: string[],
  ): Promise<RunbookRecord | null>;
  delete(id: string): Promise<{ deleted: boolean }>;
  exportContext(id: string): Promise<RunbookContextV1>;
  exportRunbooks(input: {
    ids: string[];
    includeGlobals?: boolean;
  }): Promise<RunbookExportArtifactV1>;
  importRunbooks(input: {
    artifact: RunbookExportArtifactV1;
    options?: RunbookImportOptions;
  }): Promise<RunbookImportSummary>;
  listTelemetryNeeds(): Promise<TelemetryNeedOption[]>;
  execute(input: {
    runbookId: string;
    expectedRevisionNumber?: number;
    requestKey?: string;
    parameterValues?: RunbookParameterValues;
    incidentThreadId?: string;
    triggerContext?: RunbookTriggerContext;
  }): Promise<{ executionId: string; resultId: string }>;
  continueDiagnosis(input: {
    diagnosisId: number;
    telemetryEntryId?: number;
    sourceId?: string;
    incidentThreadId?: string;
    llmProviderKey?: RunbookLlmProviderKey;
    llmModel?: string;
  }): Promise<{ executionId: string; resultId: string }>;
  getExecution(executionId: string): Promise<RunbookExecutionRecord | null>;
  listExecutions(filters?: {
    status?: RunbookExecutionStatus;
    limit?: number;
    offset?: number;
    runbookId?: string;
  }): Promise<{
    executions: RunbookExecutionSummaryRecord[];
    total: number;
    hasMore: boolean;
  }>;
  listTelemetryActivity(filters?: {
    status?: RunbookExecutionStatus;
    limit?: number;
    offset?: number;
  }): Promise<{
    executions: RunbookExecutionSummaryRecord[];
    total: number;
    hasMore: boolean;
  }>;
  getLinkedTelemetryExecution(input: {
    diagnosisId?: number;
    telemetryEntryId?: number;
  }): Promise<RunbookExecutionSummaryRecord | null>;
  cancelExecution(executionId: string): Promise<{ cancelled: boolean }>;
  onExecutionEvent(
    handler: (data: {
      resultId: string;
      executionId: string;
      incidentThreadId?: string | null;
      execution: RunbookExecutionRecord;
    }) => void,
  ): () => void;
  onChanged(handler: () => void): () => void;
}

export type AgentEvent =
  | { type: "assistant_delta"; delta: string; timestamp: string }
  | {
      type: "token_usage";
      timestamp: string;
      tokenUsage: {
        kind?: "estimate" | "actual";
        observedAt?: string;
        inputTokens: number;
        outputTokens: number;
        contextTokens?: number;
        contextLimit?: number;
        sandboxTokenBudget?: SandboxTokenBudgetMetadata;
      };
    }
  | { type: "thinking_start"; timestamp: string }
  | { type: "thinking_delta"; delta: string; timestamp: string }
  | { type: "thinking_end"; timestamp: string }
  | {
      type: "tool_start";
      toolName: string;
      toolCallId: string;
      input: JsonObject;
      timestamp: string;
    }
  | {
      type: "tool_update";
      toolCallId: string;
      chunk: string;
      truncationWarning?: boolean;
      timestamp: string;
    }
  | {
      type: "tool_end";
      toolCallId: string;
      state: string;
      output?: string;
      modelContext?: string;
      artifactId?: string;
      error?: string;
      timestamp: string;
    }
  | {
      type: "final";
      response: string;
      error?: string;
      timestamp: string;
      tokenUsage?: {
        inputTokens: number;
        outputTokens: number;
        contextTokens?: number;
        contextLimit?: number;
      };
    }
  | { type: "cancelled"; message: string; timestamp: string }
  | {
      type: "error";
      message: string;
      level?: "error" | "warning";
      timestamp: string;
    };

export interface AgentLlmSelection {
  providerKey?:
    | "groq"
    | "kilocode"
    | "openai"
    | "openai_compatible"
    | "anthropic"
    | "gemini"
    | "openrouter"
    | "claude_code"
    | "codex"
    | "opencode"
    | "antigravity";
  model?: string;
  thinkingEnabled?: boolean;
}

export interface AgentStartRequest {
  prompt: string;
  timeoutMs?: number;
  attachments?: AgentChatAttachment[];
  llm?: AgentLlmSelection;
  runbookId?: string;
  runbookRevisionNumber?: number;
  incidentThreadId?: string;
  accessLevel?: AccessLevel;
  interactionMode?: InteractionMode;
  traitValues?: Record<string, string | boolean>;
}
export const agentMessageDeliverySchema = z.enum([
  "queue",
  "steer",
]);

/** How a message sent while a turn runs is delivered: after the turn, or into it when the turn can take a steer. */
export type AgentMessageDelivery = z.infer<typeof agentMessageDeliverySchema>;

export interface AgentSendRequest {
  message: string;
  sessionId?: string;
  delivery?: AgentMessageDelivery;
  attachments?: AgentChatAttachment[];
  llm?: AgentLlmSelection;
  runbookId?: string;
  runbookRevisionNumber?: number;
  incidentThreadId?: string;
  accessLevel?: AccessLevel;
  interactionMode?: InteractionMode;
  traitValues?: Record<string, string | boolean>;
}

/** A change to a session's queued follow-ups. */
export type AgentQueueUpdateRequest =
  | { sessionId: string; action: "edit"; messageId: string; message: string; attachments?: AgentChatAttachment[] }
  | { sessionId: string; action: "remove"; messageId: string }
  | { sessionId: string; action: "reorder"; messageId: string; beforeMessageId: string | null }
  | { sessionId: string; action: "steer"; messageId: string }
  | { sessionId: string; action: "resume" };

export interface AgentSessionStatus {
  sessionId: string;
  state: "IDLE" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  startedAt: string;
  currentToolCallId: string | null;
}

export interface AgentServicePort {
  start(input: AgentStartRequest): Promise<{ sessionId: string }>;
  send(input: AgentSendRequest): Promise<{ sessionId: string }>;
  cancel(sessionId: string): Promise<void>;
  /** Edits, removes, reorders or steers a queued follow-up, or resumes a held queue. Absent where queues are not supported. */
  updateQueue?(input: AgentQueueUpdateRequest): Promise<void>;
  /** The incident's queue, after an app restart too, in the session that holds it. Absent where queues are not supported. */
  restoreQueue?(incidentThreadId: string): Promise<{ sessionId: string; snapshot: AgentSnapshotReply } | null>;
  getStatus(sessionId: string): Promise<AgentSessionStatus | null>;
  getSnapshot(sessionId: string): Promise<AgentSnapshotReply | null>;
  listRunbookAuthoringProposals(input: {
    sessionId?: string;
    incidentThreadId?: string;
  }): Promise<RunbookAuthoringProposalReview[]>;
  approveRunbookAuthoringProposal(input: {
    sessionId?: string;
    incidentThreadId?: string;
    proposalId: string;
    approvedOperationIds?: string[];
  }): Promise<RunbookAuthoringProposalDecisionResult>;
  rejectRunbookAuthoringProposal(input: {
    sessionId?: string;
    incidentThreadId?: string;
    proposalId: string;
    reason?: string;
  }): Promise<RunbookAuthoringProposalDecisionResult>;
  requestRunbookAuthoringRevision(input: {
    sessionId?: string;
    incidentThreadId?: string;
    proposalId: string;
    requestedEdit: string;
  }): Promise<RunbookAuthoringProposalDecisionResult>;
  restoreRunbookAuthoringProposal(input: {
    sessionId?: string;
    incidentThreadId?: string;
    proposalId: string;
  }): Promise<RunbookAuthoringProposalDecisionResult>;
  /** Starts or refuses a run that waits for the engineer's yes. Absent where the host has its own run approval. */
  decideRunbookRun?(input: { approvalId: string; approved: boolean }): Promise<void>;
  /** Executes or declines a pending external MCP tool call awaiting engineer approval. */
  decideMcpToolCall?(input: { approvalId: string; approved: boolean }): Promise<{ output?: string; error?: string } | undefined>;
  onEvent(
    handler: (data: AgentEventPayload<AgentEvent>) => void,
  ): () => void;
}

// LLM Provider Types
export const providerKeySchema = z.enum([
  "groq",
  "kilocode",
  "openai",
  "openai_compatible",
  "anthropic",
  "gemini",
  "openrouter",
  "typesafe",
  "claude_code",
  "codex",
  "opencode",
  "antigravity",
]);
export const providerTypeSchema = z.enum([
  "research_lab",
  "third_party",
  "self_hosted",
]);
export type ProviderKey =
  z.infer<typeof providerKeySchema>;
export type ProviderType = z.infer<typeof providerTypeSchema>;

export interface LLMProviderDto {
  id: string;
  providerKey: ProviderKey;
  displayName: string;
  providerType: ProviderType;
  baseUrl: string;
  hasApiKey: boolean;
  isConfigured: boolean;
  contextWindow?: number | null;
  model: string | null;
  availableModels: string[];
  isPrimary: boolean;
  isSelectable: boolean;
  lastTestedAt: string | null;
  testStatus: "success" | "error" | null;
  createdAt: string;
  updatedAt: string;
}

export interface LLMProviderListResponse {
  providers: LLMProviderDto[];
  enabledProviderKeys: ProviderKey[];
}

export interface SaveProviderRequest {
  contextWindow?: number | null;
  providerKey: ProviderKey;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  availableModels?: string[];
  isPrimary?: boolean;
}

export interface ListModelsRequest {
  providerKey: ProviderKey;
  apiKey?: string;
  baseUrl?: string;
}

export interface ListModelsResponse {
  providerKey: ProviderKey;
  models: string[];
  count: number;
  fetchedAt: string;
}

export interface TestConnectionRequest {
  providerKey: ProviderKey;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  requestId?: string;
}

export interface TestConnectionResponse {
  ok: boolean;
  message: string;
  latencyMs: number;
  responseText: string;
  requestId: string;
}
export const incidentThreadStateSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

export interface LLMProviderServicePort {
  /**
   * List all LLM provider configurations (global-scoped).
   */
  listProviders(): Promise<LLMProviderListResponse>;

  /**
   * Save or update a provider configuration.
   * Admin only. API key is encrypted at rest and never returned.
   */
  saveProvider(request: SaveProviderRequest): Promise<LLMProviderDto>;

  /**
   * Set a provider as the primary/default for the organization.
   * Admin only.
   */
  setPrimaryProvider(providerId: string): Promise<LLMProviderDto[]>;

  /**
   * Fetch available models from a provider's API.
   * Admin only.
   */
  listModels(request: ListModelsRequest): Promise<ListModelsResponse>;

  /**
   * Test connectivity to a provider's API.
   * Admin only.
   */
  testConnection(
    request: TestConnectionRequest,
  ): Promise<TestConnectionResponse>;

  /**
   * Delete a provider configuration.
   * Admin only. No other provider becomes primary when the primary is deleted.
   */
  deleteProvider(providerId: string): Promise<{ deleted: boolean }>;
}

// ── Incident Types ───────────────────────────────────────────────────────────────

export type IncidentThreadState =
  z.infer<typeof incidentThreadStateSchema>;
export const incidentMessageKindSchema = z.enum([
  "user",
  "assistant",
  "system",
  "tool",
]);
export const incidentMessageStatusSchema = z.enum([
  "pending",
  "streaming",
  "complete",
  "error",
]);

export type IncidentMessageKind = z.infer<typeof incidentMessageKindSchema>;

export type IncidentMessageStatus =
  z.infer<typeof incidentMessageStatusSchema>;

export interface IncidentImageAttachment {
  id: string;
  type: "image";
  name: string;
  mimeType: string;
  sizeBytes: number;
  dataUrl?: string; // Optional - not stored in DB for efficiency
}

export interface IncidentCsvAttachment {
  id: string;
  type: "csv";
  name: string;
  mimeType: "text/csv";
  sizeBytes: number;
  text: string;
  rowCount: number;
  totalRowCount: number;
}

export interface IncidentTextAttachment {
  id: string;
  type: "text";
  name: string;
  mimeType: ComposerTextAttachmentMimeType;
  sizeBytes: number;
  text: string;
}

export type IncidentAttachment =
  | IncidentImageAttachment
  | IncidentCsvAttachment
  | IncidentTextAttachment;

export interface IncidentToolCall {
  toolCallId: string;
  toolName: string;
  state: "running" | "done" | "failed";
  input?: JsonObject;
  output?: string;
  modelContext?: string;
  error?: string;
}

export interface IncidentThreadDto {
  tokenUsage?: AgentThreadTokenUsage | null;
  id: string;
  title: string;
  prompt: string;
  state: IncidentThreadState;
  runbookId?: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  deletedAt: string | null;
  lastMessagePreview?: string | null;
  messageCount?: number;
}

export interface IncidentMessageDto {
  id: string;
  threadId: string;
  sortOrder: number;
  kind: IncidentMessageKind;
  text: string | null;
  streamText: string | null;
  finalText: string | null;
  status: IncidentMessageStatus | null;
  errorMsg: string | null;
  toolCalls: IncidentToolCall[];
  attachments: IncidentAttachment[];
  createdAt: string;
  updatedAt: string;
}

export interface IncidentsServicePort {
  /**
   * List all incident threads for the current user.
   */
  listThreads(options?: {
    state?: IncidentThreadState;
    includeArchived?: boolean;
    includeDeleted?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<{ threads: IncidentThreadDto[]; total: number }>;

  /**
   * Get a thread with its messages.
   */
  getThreadDetail(threadId: string): Promise<{
    thread: IncidentThreadDto;
    messages: IncidentMessageDto[];
  } | null>;

  /**
   * Create a new incident thread.
   */
  createThread(input: {
    title?: string;
    prompt: string;
    runbookId?: string;
  }): Promise<IncidentThreadDto>;

  /**
   * Update thread title or state.
   */
  updateThread(input: {
    threadId: string;
    title?: string;
    state?: IncidentThreadState;
    runbookId?: string | null;
  }): Promise<IncidentThreadDto | null>;

  /**
   * Archive a thread.
   */
  archiveThread(threadId: string): Promise<{ archived: boolean }>;

  /**
   * Restore a previously archived thread.
   */
  unarchiveThread(threadId: string): Promise<{ archived: boolean }>;

  /**
   * Append a message to a thread.
   */
  appendMessage(input: {
    threadId: string;
    message: Omit<
      IncidentMessageDto,
      "id" | "threadId" | "createdAt" | "updatedAt"
    >;
  }): Promise<IncidentMessageDto>;

  /**
   * Update a message (used for streaming).
   */
  updateMessage(
    messageId: string,
    updates: Partial<
      Omit<IncidentMessageDto, "id" | "threadId" | "createdAt" | "updatedAt">
    >,
  ): Promise<IncidentMessageDto | null>;
}

export interface BitsentryServicePorts {
  diagnosis?: DiagnosisServicePort;
  settings?: SettingsServicePort;
  globalVariables?: GlobalVariablesServicePort;
  auth?: AuthServicePort;
  runtime?: RuntimeServicePort;
  errorSources?: ErrorSourcesServicePort;
  connectors?: ConnectorsServicePort;
  mcpServers?: McpServersClientPort;
  mcpAccess?: McpAccessClientPort;
  runbooks: RunbooksServicePort;
  agent?: AgentServicePort;
  llmProviders?: LLMProviderServicePort;
  incidents?: IncidentsServicePort;
}
