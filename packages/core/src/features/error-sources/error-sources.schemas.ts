import { jsonObjectSchema } from "../../shared/json";
import { z } from 'zod';

export const errorSourceTypeSchema = z.string().trim().min(1);
export type ErrorSourceType = z.infer<typeof errorSourceTypeSchema>;

export const logLevelThresholdSchema = z.enum([
  'error',
  'warning',
  'info',
  'debug',
]);

export const errorSourceRowSchema = z.object({
  id: z.string(),
  sourceType: errorSourceTypeSchema,
  name: z.string(),
  // Provider configuration is safe-to-display metadata used to repopulate
  // edit forms. Secrets such as access tokens must never be returned here.
  configuration: jsonObjectSchema.optional(),
  syncEnabled: z.boolean(),
  autoDiagnosisEnabled: z.boolean(),
  logLevelThreshold: logLevelThresholdSchema,
  lastSyncAt: z.string().nullable(),
  lastSyncStatus: z.string().nullable(),
  lastSyncError: z.string().nullable(),
});

export const createConnectorErrorSourceSchema = z.object({
  connectorId: z.string().trim().min(1),
  sourceType: errorSourceTypeSchema,
  name: z.string().trim().min(1),
  setupValues: jsonObjectSchema.optional(),
  configuration: jsonObjectSchema.optional(),
  additionalMetadata: jsonObjectSchema.optional(),
  logLevelThreshold: logLevelThresholdSchema.default('error'),
  syncEnabled: z.boolean().default(true),
  autoDiagnosisEnabled: z.boolean().default(true),
});

export const createErrorSourceSchema = createConnectorErrorSourceSchema;

export const syncErrorSourceSchema = z.object({
  id: z.string().trim().min(1),
  logLevelThreshold: logLevelThresholdSchema,
  syncEnabled: z.boolean(),
});

export const updateErrorSourceSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).optional(),
    setupValues: jsonObjectSchema.optional(),
    logLevelThreshold: logLevelThresholdSchema.optional(),
    syncEnabled: z.boolean().optional(),
    autoDiagnosisEnabled: z.boolean().optional(),
  })
  .refine(
    ({
      name,
      setupValues,
      logLevelThreshold,
      syncEnabled,
      autoDiagnosisEnabled,
    }) =>
      name !== undefined ||
      setupValues !== undefined ||
      logLevelThreshold !== undefined ||
      syncEnabled !== undefined ||
      autoDiagnosisEnabled !== undefined,
    {
      message: 'Provide at least one field to update.',
      path: ['id'],
    },
  );

export const errorSourceSyncResultSchema = z.object({
  sourceId: z.string(),
  syncedIssues: z.number(),
  syncedEvents: z.number(),
  error: z.string().optional(),
});
