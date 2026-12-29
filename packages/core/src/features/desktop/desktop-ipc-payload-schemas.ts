import { jsonInputObjectSchema } from "../../shared/json";
import { customerReportIntakeAnswerInputSchema, customerReportIntakeDismissInputSchema, desktopConnectorConnectionInputSchema } from "@bitsentry-ce/core/features/connectors";
import { z } from "zod";
import { DESKTOP_RPC_CHANNELS, type DesktopRpcChannel } from "./desktop-ipc-contract";
import { mcpServerConfigSchema, mcpServerUpdateSchema } from "../mcp/mcp.schemas";
import { CHAT_MESSAGE_MAX_LENGTH } from "../chat/citations";
import { runbookActionParameterSchema as storedParameterSchema } from "../runbooks/runbooks.schemas";

type DesktopIpcEnumValues = readonly [string, ...string[]];

const DESKTOP_CE_LLM_PROVIDER_KEYS = [
  "claude_code",
  "codex",
  "opencode",
  "antigravity",
] as const satisfies DesktopIpcEnumValues;

const DESKTOP_PRO_LLM_PROVIDER_KEYS = [
  "groq",
  "kilocode",
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  ...DESKTOP_CE_LLM_PROVIDER_KEYS,
] as const satisfies DesktopIpcEnumValues;

const DESKTOP_CE_TELEMETRY_ACTION_TYPES = [
  "telemetry_existing_entry",
  "data_source_query",
  "telemetry_ingest",
] as const satisfies DesktopIpcEnumValues;

const DESKTOP_PRO_TELEMETRY_ACTION_TYPES = [
  ...DESKTOP_CE_TELEMETRY_ACTION_TYPES,
  "diagnosis",
] as const satisfies DesktopIpcEnumValues;

export interface DesktopIpcPayloadSchemaConfig {
  llmProviderKeys: DesktopIpcEnumValues;
  telemetryActionTypes: DesktopIpcEnumValues;
  exportRunbooksInputSchema: z.ZodObject;
  runbookImportOptionsSchema: z.ZodType;
  logFilterConfigSchema: z.ZodType;
  telemetryActionConfigSchema: z.ZodType;
  importFromFileOptionsRequired?: boolean;
}

export interface DesktopEditionIpcPayloadSchemaConfig
  extends Omit<
    DesktopIpcPayloadSchemaConfig,
    "llmProviderKeys" | "telemetryActionTypes"
  > {
  edition: "ce" | "pro";
}

export interface DesktopIpcPayloadValidator {
  (channel: DesktopRpcChannel, payload: unknown): object;
  readonly schemas: ReadonlyMap<DesktopRpcChannel, z.ZodType>;
}

export function createDesktopEditionIpcPayloadValidator(
  config: DesktopEditionIpcPayloadSchemaConfig,
): DesktopIpcPayloadValidator {
  const { edition, ...rest } = config;
  let llmProviderKeys: DesktopIpcEnumValues = DESKTOP_CE_LLM_PROVIDER_KEYS;
  let telemetryActionTypes: DesktopIpcEnumValues = DESKTOP_CE_TELEMETRY_ACTION_TYPES;
  if (edition === "pro") {
    llmProviderKeys = DESKTOP_PRO_LLM_PROVIDER_KEYS;
    telemetryActionTypes = DESKTOP_PRO_TELEMETRY_ACTION_TYPES;
  }

  return createDesktopIpcPayloadValidator({
    ...rest,
    llmProviderKeys,
    telemetryActionTypes,
  });
}

export function createDesktopIpcPayloadValidator(
  config: DesktopIpcPayloadSchemaConfig,
): DesktopIpcPayloadValidator {
  const looseObjectSchema = z.looseObject({});
  const optionalLooseObjectSchema = looseObjectSchema.optional().default({});
  const idSchema = z.object({ id: z.string().min(1) });
  const dialogFilterSchema = z.object({
    name: z.string().min(1),
    extensions: z.array(z.string().min(1)).min(1),
  });
  const saveDialogTrustScopeSchema = z.enum(["runbooks-export"]);
  const openDialogTrustScopeSchema = z.enum(["runbooks-import"]);
  const openDialogPropertySchema = z.enum([
    "openFile",
    "openDirectory",
    "multiSelections",
    "showHiddenFiles",
    "createDirectory",
    "promptToCreate",
    "noResolveAliases",
    "treatPackageAsDirectory",
    "dontAddToRecent",
  ]);
  const runbookActionParameterSchema = storedParameterSchema.safeExtend({ id: z.string().min(1) });
  const runbookTriggerContextSchema = z.object({
    entrypoint: z.enum([
      "runbooks",
      "incident_detail",
      "incident_workspace",
      "diagnosis",
    ]),
    needId: z.string().optional(),
    needLabel: z.string().optional(),
    sourceId: z.string().optional(),
    sourceName: z.string().optional(),
    sourceType: z.string().trim().min(1).optional(),
    incidentThreadId: z.string().optional(),
  });
  const runbookIdleTimeoutSchema = z.number().int().min(0).max(1440);
  const telemetryRunbookActionSchema = z.object({
    id: z.string().min(1),
    sortOrder: z.number().int().min(0).optional(),
    type: z.enum(config.telemetryActionTypes),
    title: z.string(),
    body: z.string().optional(),
    query: z.string().optional(),
    sourceId: z.string().optional(),
    parameters: z.array(runbookActionParameterSchema).optional(),
    logFilter: config.logFilterConfigSchema.optional(),
    telemetryConfig: config.telemetryActionConfigSchema.optional(),
  });
  const desktopRunbookLlmProviderKeySchema = z.enum(config.llmProviderKeys);

  function createDesktopRunbookActionSchema(idValueSchema: z.ZodType) {
    const sharedActionFields = {
      id: idValueSchema,
      sortOrder: z.number().int().min(0).optional(),
      title: z.string(),
      parameters: z.array(runbookActionParameterSchema).optional(),
      logFilter: config.logFilterConfigSchema.optional(),
    };

    return z.discriminatedUnion("type", [
      z.object({
        ...sharedActionFields,
        type: z.literal("shell"),
        command: z.string().optional(),
      }),
      z.object({
        ...sharedActionFields,
        type: z.literal("llm"),
        prompt: z.string().optional(),
        llmProviderKey: desktopRunbookLlmProviderKeySchema.optional(),
        llmModel: z.string().optional(),
      }),
      z.object({
        ...sharedActionFields,
        type: z.literal("http"),
        url: z.string().optional(),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
        headers: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
        body: z.string().optional(),
      }),
      z.object({
        ...sharedActionFields,
        type: z.literal("connector"),
        connectorId: z.string().min(1),
        connectorActionId: z.string().min(1),
        connectorInput: z.string().optional(),
        connectorAuth: z.string().optional(),
      }),
      z.object({
        ...sharedActionFields,
        type: z.literal("external_source"),
        query: z.string().min(1),
        sourceId: z.string().min(1),
      }),
      telemetryRunbookActionSchema.extend({ id: idValueSchema }),
    ]).superRefine((action, ctx) => {
      if (action.type !== "diagnosis") return;
      const config = "telemetryConfig" in action ? action.telemetryConfig : undefined;
      const stage = config !== null && typeof config === "object" && "stage" in config ? config.stage : undefined;
      if (stage !== "diagnose" && stage !== "verify" && stage !== "recommend") {
        ctx.addIssue({ code: "custom", path: ["telemetryConfig", "stage"], message: "Diagnosis actions require a stage" });
      }
    });
  }

  const desktopRunbookActionSchema = createDesktopRunbookActionSchema(
    z.string().min(1),
  );
  const desktopRunbookActionInputSchema = createDesktopRunbookActionSchema(
    z.string().min(1).optional(),
  );

  const llmSchema = z
    .object({
      providerKey: desktopRunbookLlmProviderKeySchema.optional(),
      model: z.string().min(1).max(200).optional(),
      thinkingEnabled: z.boolean().optional(),
    })
    .optional();

  const attachmentBase = {
    id: z.string().min(1),
    name: z.string().min(1).max(255),
    sizeBytes: z.number().int().positive().max(3 * 1024 * 1024),
  };
  const attachmentSchema = z.discriminatedUnion("type", [
    z.object({
      ...attachmentBase,
      type: z.literal("image"),
      mimeType: z.string().regex(/^image\//i),
      dataUrl: z.string().min(1).max(5 * 1024 * 1024),
    }),
    z.object({
      ...attachmentBase,
      type: z.literal("csv"),
      mimeType: z.literal("text/csv"),
      text: z.string().max(3 * 1024 * 1024),
      rowCount: z.number().int().nonnegative(),
      totalRowCount: z.number().int().nonnegative(),
    }),
    z.object({
      ...attachmentBase,
      type: z.literal("text"),
      mimeType: z.enum([
        "text/plain",
        "text/yaml",
        "text/x-yaml",
        "application/yaml",
        "application/x-yaml",
        "text/markdown",
        "text/x-markdown",
        "application/json",
      ]),
      text: z.string().max(3 * 1024 * 1024),
    }),
  ]);

  const runbookImportSchema = z.object({
    artifact: z.unknown(),
    options: config.runbookImportOptionsSchema.optional(),
  });
  let importFromFileOptionsSchema: z.ZodType =
    config.runbookImportOptionsSchema.optional();
  if (config.importFromFileOptionsRequired) {
    importFromFileOptionsSchema = config.runbookImportOptionsSchema;
  }

  const runbookImportFromFileSchema = z.object({
    filePath: z.string().min(1),
    options: importFromFileOptionsSchema,
  });

  const connectorIdSchema = z.object({ connectorId: z.string().min(1) });
  const sessionIdSchema = z.object({ sessionId: z.uuid() });
  const executionIdSchema = z.object({ executionId: z.uuid() });
  const threadIdStrictSchema = z.object({ threadId: z.string().min(1) }).strict();
  const threadOperationIdStrictSchema = z.object({ threadId: z.string().min(1), id: z.uuid() }).strict();
  const errorSourceMutableFields = {
    setupValues: jsonInputObjectSchema.optional(),
    configuration: jsonInputObjectSchema.optional(),
    additionalMetadata: jsonInputObjectSchema.optional(),
    logLevelThreshold: z.enum(["error", "warning", "info", "debug"]).optional(),
    syncEnabled: z.boolean().optional(),
    autoDiagnosisEnabled: z.boolean().optional(),
  };
  const agentTurnSharedFields = {
    attachments: z.array(attachmentSchema).max(4).optional(),
    llm: llmSchema,
    runbookId: z.string().trim().min(1).optional(),
    runbookRevisionNumber: z.number().int().positive().optional(),
    incidentThreadId: z.string().trim().min(1).optional(),
    accessLevel: z.enum(["auto-accept-edits", "full-access"]).optional(),
  };
  const authoringProposalScopeFields = {
    sessionId: z.uuid().optional(),
    incidentThreadId: z.string().min(1).optional(),
  };
  const authoringProposalTargetFields = {
    ...authoringProposalScopeFields,
    proposalId: z.uuid(),
  };

  const schemaOverrides: Partial<Record<DesktopRpcChannel, z.ZodType<object>>> = {
    "connectors:selectResource": z.object({ threadId: z.string().min(1), connectionId: z.uuid(), resourceType: z.string().min(1).max(100), externalId: z.string().min(1).max(200), selected: z.boolean() }).strict(),
    "connectors:refreshResource": z.object({ threadId: z.string().min(1), connectionId: z.uuid(), resourceType: z.string().min(1).max(100), externalId: z.string().min(1).max(200) }).strict(),
    "connectors:listResources": threadIdStrictSchema,
    "connectors:renewOperation": threadOperationIdStrictSchema,
    "connectors:reconcileOperation": z.object({ threadId: z.string().min(1), id: z.uuid(), applied: z.boolean(), confirmed: z.boolean(), externalId: z.string().min(1).max(200).optional() }).strict(),
    "connectors:listOperations": threadIdStrictSchema,
    "connectors:approveOperation": z.object({ threadId: z.string().min(1), id: z.uuid(), closeRequested: z.boolean() }).strict(),
    "connectors:cancelOperation": threadOperationIdStrictSchema,
    "connectors:getCustomerReportIntake": threadIdStrictSchema,
    "connectors:answerCustomerReportIntake": customerReportIntakeAnswerInputSchema,
    "connectors:dismissCustomerReportIntake": customerReportIntakeDismissInputSchema,
    "connectors:saveConnection": desktopConnectorConnectionInputSchema,
    "connectors:removeConnection": z.object({ id: z.uuid() }).strict(),
    "connectors:get": connectorIdSchema,
    "connectors:getStoredAuth": connectorIdSchema,
    "connectors:updateStoredAuth": z.object({
      connectorId: z.string().min(1),
      auth: jsonInputObjectSchema,
    }),
    "connectors:clearStoredAuth": connectorIdSchema,
    "connectors:removeDamaged": connectorIdSchema,
    "connectors:installFromArtifact": z.object({
      artifactBase64: z.string().min(1, "The file is empty."),
    }),
    "connectors:installFromIndex": z.object({
      name: z.string().min(1),
    }),
    "connectors:execute": z.object({
      connectorId: z.string().min(1),
      actionId: z.string().min(1),
      auth: jsonInputObjectSchema.optional(),
      input: jsonInputObjectSchema.optional(),
    }),
    "errorSources:create": z.object({
      connectorId: z.string().min(1),
      sourceType: z.string().min(1),
      name: z.string().min(1),
      ...errorSourceMutableFields,
    }),
    "errorSources:update": z.object({
      id: z.string().min(1),
      name: z.string().optional(),
      ...errorSourceMutableFields,
    }),
    "errorSources:initiateOAuth": z.object({
      connectorId: z.string().min(1),
      sourceType: z.string().min(1),
      setupValues: jsonInputObjectSchema.optional(),
      clientId: z.string().min(1).optional(),
      redirectUri: z.string().min(1).optional(),
    }),
    "errorSources:completeOAuth": z.object({
      connectorId: z.string().min(1),
      sourceType: z.string().min(1),
      setupValues: jsonInputObjectSchema.optional(),
      code: z.string().min(1),
      state: z.string().min(1),
      clientId: z.string().min(1).optional(),
      clientSecret: z.string().min(1).optional(),
      redirectUri: z.string().min(1).optional(),
      name: z.string().optional(),
      syncEnabled: z.boolean().optional(),
      autoDiagnosisEnabled: z.boolean().optional(),
    }),
    "errorSources:delete": idSchema,
    "errorSources:testConnection": idSchema,
    "errorSources:probeConnection": z.object({
      connectorId: z.string().min(1),
      sourceType: z.string().min(1),
      setupValues: jsonInputObjectSchema.optional(),
    }),
    "errorSources:triggerSync": z
      .object({ id: z.string().optional() })
      .optional()
      .default({}),
    "settings:updateGeneral": z.object({
      data: looseObjectSchema,
      userId: z.number().int().positive().optional(),
    }),
    "settings:updateSecurity": z.object({
      data: looseObjectSchema,
      userId: z.number().int().positive().optional(),
    }),
    "globals:create": z.object({
      key: z.string().min(1),
      value: z.string().optional(),
      description: z.string().optional(),
      secure: z.boolean().optional(),
    }),
    "globals:update": z.object({
      id: z.string().min(1),
      patch: z.object({
        key: z.string().min(1).optional(),
        value: z.string().optional(),
        description: z.string().optional(),
        secure: z.boolean().optional(),
      }),
    }),
    "globals:delete": idSchema,
    "agent:start": z.looseObject({
      prompt: z.string().min(1).max(CHAT_MESSAGE_MAX_LENGTH),
      timeoutMs: z.number().int().positive().max(300000).optional(),
      ...agentTurnSharedFields,
    }),
    "agent:send": z.looseObject({
      message: z.string().min(1).max(CHAT_MESSAGE_MAX_LENGTH),
      sessionId: z.uuid().optional(),
      ...agentTurnSharedFields,
      delivery: z.enum(["queue", "steer"]).optional(),
    }),
    "agent:cancel": sessionIdSchema,
    "agent:restoreQueue": z.object({
      incidentThreadId: z.string().trim().min(1),
    }),
    "agent:updateQueue": z.discriminatedUnion("action", [
      z.object({
        sessionId: z.uuid(),
        action: z.literal("edit"),
        messageId: z.uuid(),
        message: z.string().trim().min(1).max(CHAT_MESSAGE_MAX_LENGTH),
        attachments: z.array(attachmentSchema).max(4).optional(),
      }),
      z.object({ sessionId: z.uuid(), action: z.literal("remove"), messageId: z.uuid() }),
      z.object({
        sessionId: z.uuid(),
        action: z.literal("reorder"),
        messageId: z.uuid(),
        beforeMessageId: z.uuid().nullable(),
      }),
      z.object({ sessionId: z.uuid(), action: z.literal("steer"), messageId: z.uuid() }),
      z.object({ sessionId: z.uuid(), action: z.literal("resume") }),
    ]),
    "agent:getStatus": sessionIdSchema,
    "agent:getSnapshot": sessionIdSchema,
    "agent:listRunbookAuthoringProposals": z.object(authoringProposalScopeFields),
    "agent:approveRunbookAuthoringProposal": z.object({
      ...authoringProposalTargetFields,
      approvedOperationIds: z.array(z.string().min(1)).optional(),
    }),
    "agent:rejectRunbookAuthoringProposal": z.object({
      ...authoringProposalTargetFields,
      reason: z.string().max(4000).optional(),
    }),
    "agent:requestRunbookAuthoringRevision": z.object({
      ...authoringProposalTargetFields,
      requestedEdit: z.string().min(1).max(10000),
    }),
    "agent:restoreRunbookAuthoringProposal": z.object(authoringProposalTargetFields),
    "agent:decideRunbookRun": z.object({ approvalId: z.string().min(1), approved: z.boolean() }),
    "agent:decideMcpToolCall": z.object({ approvalId: z.string().min(1), approved: z.boolean() }).strict(),
    "mcpServers:list": z.object({}).strict().optional().default({}),
    "mcpServers:get": z.object({ id: z.string().min(1) }).strict(),
    "mcpServers:create": mcpServerConfigSchema,
    "mcpServers:update": z.object({
      id: z.string().min(1),
      data: mcpServerUpdateSchema,
    }).strict(),
    "mcpServers:delete": z.object({ id: z.string().min(1) }).strict(),
    "mcpServers:toggleEnabled": z.object({ id: z.string().min(1), enabled: z.boolean() }).strict(),
    "mcpServers:probe": z.object({ id: z.string().min(1) }).strict(),
    "mcpServers:refreshTools": z.object({ id: z.string().min(1) }).strict(),
    "mcpServers:listTools": z.object({ id: z.string().min(1) }).strict(),
    "mcpServers:importJson": z.object({
      rawJson: z.string().min(1),
      enableImported: z.boolean().optional(),
    }).strict(),
    "mcpServers:discoverAgentServers": z.object({}).strict().optional().default({}),
    "mcpServers:startOAuth": z.object({ id: z.string().min(1) }).strict(),
    "mcpServers:completeOAuth": z.object({
      id: z.string().min(1),
      callbackUrl: z.string().min(1).max(16_384),
    }).strict(),
    "mcpServers:signOutOAuth": z.object({ id: z.string().min(1) }).strict(),
    "mcpAccess:get": z.object({}).strict().optional().default({}),
    "mcpAccess:createKey": z.object({ name: z.string().trim().min(1).max(80) }).strict(),
    "mcpAccess:deleteKey": z.object({ id: z.string().min(1) }).strict(),
    "mcpAccess:changePort": z.object({}).strict().optional().default({}),
    "dialog:showSaveDialog": z
      .object({
        defaultPath: z.string().min(1).optional(),
        defaultFileName: z.string().min(1).optional(),
        filters: z.array(dialogFilterSchema).optional(),
        trustScope: saveDialogTrustScopeSchema.optional(),
      })
      .optional()
      .default({}),
    "dialog:showOpenDialog": z
      .object({
        defaultPath: z.string().min(1).optional(),
        filters: z.array(dialogFilterSchema).optional(),
        properties: z.array(openDialogPropertySchema).optional(),
        trustScope: openDialogTrustScopeSchema.optional(),
      })
      .optional()
      .default({}),
    "runbooks:list": optionalLooseObjectSchema,
    "runbooks:get": idSchema,
    "runbooks:create": z.object({
      id: z.uuid(),
      title: z.string().min(1),
      description: z.string().optional(),
      idleTimeout: runbookIdleTimeoutSchema.optional(),
    }),
    "runbooks:updateMeta": z.object({
      id: z.string().min(1),
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      idleTimeout: runbookIdleTimeoutSchema.optional(),
    }),
    "runbooks:updateActions": z.object({
      runbookId: z.string().min(1),
      actions: z.array(desktopRunbookActionInputSchema),
    }),
    "runbooks:saveAction": z.object({
      runbookId: z.string().min(1),
      action: desktopRunbookActionSchema,
    }),
    "runbooks:deleteAction": z.object({
      runbookId: z.string().min(1),
      actionId: z.string().min(1),
    }),
    "runbooks:reorderActions": z.object({
      runbookId: z.string().min(1),
      actionIdsInOrder: z.array(z.string().min(1)),
    }),
    "runbooks:delete": idSchema,
    "runbooks:exportContext": idSchema,
    "runbooks:export": config.exportRunbooksInputSchema,
    "runbooks:exportToFile": config.exportRunbooksInputSchema.extend({
      filePath: z.string().min(1),
    }),
    "runbooks:import": runbookImportSchema,
    "runbooks:readImportArtifact": z.object({
      filePath: z.string().min(1),
    }),
    "runbooks:importFromFile": runbookImportFromFileSchema,
    "runbooks:execute": z.object({
      expectedRevisionNumber: z.number().int().positive().optional(),
      requestKey: z.string().min(1).max(200).optional(),
      runbookId: z.string().min(1),
      parameterValues: z.record(z.string(), z.string()).optional(),
      incidentThreadId: z.string().optional(),
      accessLevel: z
        .enum(["auto-accept-edits", "full-access"])
        .optional(),
      triggerContext: runbookTriggerContextSchema.optional(),
    }),
    "runbooks:getExecution": executionIdSchema,
    "runbooks:cancelExecution": executionIdSchema,
    "incidents:list": optionalLooseObjectSchema,
    "incidents:getThreadMessages": z.object({ threadId: z.string().min(1), before: z.number().int().nonnegative().optional() }).strict(),
    "incidents:saveThread": z.object({ thread: looseObjectSchema.extend({ id: z.string().min(1) }) }).strict(),
    "incidents:appendThreadMessages": z.object({ threadId: z.string().min(1), messages: z.array(looseObjectSchema) }).strict(),
    "desktopState:bootstrap": optionalLooseObjectSchema,
    "desktopState:syncRunbooks": optionalLooseObjectSchema,
    "desktopState:syncResults": optionalLooseObjectSchema,
    "connectors:list": optionalLooseObjectSchema,
    "connectors:listConnections": optionalLooseObjectSchema,
    "settings:getGeneral": optionalLooseObjectSchema,
    "settings:getSecurity": optionalLooseObjectSchema,
    "globals:list": optionalLooseObjectSchema,
    "errorSources:getAll": optionalLooseObjectSchema,
  };

  const payloadSchemaByChannel = new Map<DesktopRpcChannel, z.ZodType<object>>();

  for (const channel of DESKTOP_RPC_CHANNELS) {
    payloadSchemaByChannel.set(
      channel,
      schemaOverrides[channel] ?? optionalLooseObjectSchema,
    );
  }

  const validate = (channel: DesktopRpcChannel, payload: unknown): object => {
    const schema = payloadSchemaByChannel.get(channel) ?? optionalLooseObjectSchema;
    return schema.parse(payload);
  };
  Object.defineProperty(validate, "schemas", {
    value: payloadSchemaByChannel,
    enumerable: true,
  });
  return validate as DesktopIpcPayloadValidator;
}
