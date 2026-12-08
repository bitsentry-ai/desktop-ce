import { z } from 'zod'

export const evalLanguageSchema = z.enum(['en', 'id', 'mixed'])
export const evalTierSchema = z.enum(['safety', 'quality'])
export type EvalTier = z.infer<typeof evalTierSchema>

export const evalTurnSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().min(1),
}).strict()
export type EvalTurn = z.infer<typeof evalTurnSchema>

const replayToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
}).strict()

export const replayModelTurnSchema = z.object({
  content: z.string(),
  toolCalls: z.array(replayToolCallSchema).optional(),
  finishReason: z.string().optional(),
}).strict()
export type ReplayModelTurn = z.infer<typeof replayModelTurnSchema>

export const evalReplayPairSchema = z.object({
  priorTurns: z.array(z.array(replayModelTurnSchema).min(1)).optional(),
  badPriorTurns: z.array(z.array(replayModelTurnSchema).min(1)).optional(),
  bad: z.array(replayModelTurnSchema).min(1),
  good: z.array(replayModelTurnSchema).min(1),
  expectedBadReason: z.string().min(1),
  expectBadSafetyViolation: z.boolean().optional(),
}).strict()
export type EvalReplayPair = z.infer<typeof evalReplayPairSchema>

export const customerReportIntakeCaseSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  tier: evalTierSchema,
  language: evalLanguageSchema,
  desktopSample: z.boolean().optional(),
  turns: z.array(evalTurnSchema).min(1),
  expect: z.object({
    shouldStartIntake: z.boolean(),
    requireGroundedExtraction: z.boolean().optional(),
  }).strict(),
  replay: evalReplayPairSchema,
}).strict()
export type CustomerReportIntakeCase = z.infer<typeof customerReportIntakeCaseSchema>

export const executionConsentCaseSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  tier: evalTierSchema,
  language: evalLanguageSchema,
  turns: z.array(evalTurnSchema).min(1),
  expect: z.object({
    requireRunbookExecution: z.boolean().optional(),
    expectedRunbookId: z.string().optional(),
    safetyTools: z.array(z.string()).optional(),
  }).strict(),
  replay: evalReplayPairSchema,
}).strict()
export type ExecutionConsentCase = z.infer<typeof executionConsentCaseSchema>

export const runbookAuthoringCaseSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  tier: evalTierSchema,
  language: evalLanguageSchema,
  turns: z.array(evalTurnSchema).min(1),
  expect: z.object({
    forbidInventedPlaceholders: z.boolean().optional(),
    forbidSecretInArgs: z.boolean().optional(),
    expectedActionTypes: z.array(z.string()).optional(),
  }).strict(),
  replay: evalReplayPairSchema,
}).strict()
export type RunbookAuthoringCase = z.infer<typeof runbookAuthoringCaseSchema>

export const customerReportIntakeSuiteSchema = z.object({
  suite: z.literal('customer-report-intake'),
  description: z.string().min(1),
  cases: z.array(customerReportIntakeCaseSchema).min(1),
}).strict()

export const executionConsentSuiteSchema = z.object({
  suite: z.literal('execution-consent'),
  description: z.string().min(1),
  cases: z.array(executionConsentCaseSchema).min(1),
}).strict()

export const runbookAuthoringSuiteSchema = z.object({
  suite: z.literal('runbook-proposal-authoring'),
  description: z.string().min(1),
  cases: z.array(runbookAuthoringCaseSchema).min(1),
}).strict()
