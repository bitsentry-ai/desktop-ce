import { z } from 'zod'
import { asRecord, asString, type AccessLevel, type JsonInputObject } from '../types.js'

export const CODEX_MCP_ELICITATION_METHOD = 'mcpServer/elicitation/request'

export const codexApprovalChoiceSchema = z.enum([
  'allow-host-tool',
  'allow-file-change',
  'allow-full-access',
  'deny',
])
export type CodexApprovalChoice = z.infer<typeof codexApprovalChoiceSchema>

export interface CodexApprovalDecision {
  choice: CodexApprovalChoice
  result: JsonInputObject
}

/** The approval and sandbox policies sent on `turn/start` for an access level. */
export interface CodexPolicies {
  approvalPolicy: 'untrusted' | 'never'
  sandboxPolicy: { type: 'workspaceWrite' } | { type: 'readOnly' } | { type: 'dangerFullAccess' }
}

/** A log-safe outline of an MCP elicitation request: its keys and kinds, never its values. */
export interface CodexMcpElicitationSummary {
  paramKeys: string[]
  serverName: string | null
  mode: string | null
  metadataKeys: string[]
  approvalKind: string | null
  requestedSchemaShape: CodexRequestedSchemaShape | null
}

interface CodexRequestedSchemaShape {
  keys: string[]
  type: string | null
  propertyKeys: string[] | null
}

export function getCodexPolicies(accessLevel: AccessLevel): CodexPolicies {
  if (accessLevel === 'full-access') {
    return {
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    }
  }
  if (accessLevel === 'runbook-only') {
    return { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly' } }
  }
  return {
    approvalPolicy: 'untrusted',
    sandboxPolicy: { type: 'workspaceWrite' },
  }
}

export function isHostMcpToolApprovalElicitation(
  params: unknown,
  hostMcpServerName: string | undefined,
): boolean {
  if (hostMcpServerName === undefined || hostMcpServerName === '') return false
  const record = asRecord(params)
  const requestedSchema = asRecord(record?.requestedSchema)
  const properties = asRecord(requestedSchema?.properties)

  return (
    asString(record?.serverName) === hostMcpServerName &&
    asString(record?.mode) === 'form' &&
    asString(requestedSchema?.type) === 'object' &&
    properties !== undefined &&
    Object.keys(properties).length === 0
  )
}

function summarizeRequestedSchema(value: unknown): CodexRequestedSchemaShape | null {
  const schema = asRecord(value)
  if (schema === undefined) return null
  const properties = asRecord(schema.properties)
  return {
    keys: Object.keys(schema).sort(),
    type: asString(schema.type) ?? null,
    propertyKeys: properties === undefined ? null : Object.keys(properties).sort(),
  }
}

export function summarizeCodexMcpElicitation(params: unknown): CodexMcpElicitationSummary {
  const record = asRecord(params)
  const metadata = asRecord(record?._meta)
  return {
    paramKeys: record === undefined ? [] : Object.keys(record).sort(),
    serverName: asString(record?.serverName)?.slice(0, 120) ?? null,
    mode: asString(record?.mode) ?? null,
    metadataKeys: metadata === undefined ? [] : Object.keys(metadata).sort(),
    approvalKind: asString(metadata?.codex_approval_kind) ?? null,
    requestedSchemaShape: summarizeRequestedSchema(record?.requestedSchema),
  }
}

function chooseMcpElicitationResponse(
  params: unknown,
  hostMcpServerName: string | undefined,
): CodexApprovalDecision {
  if (isHostMcpToolApprovalElicitation(params, hostMcpServerName)) {
    return {
      choice: 'allow-host-tool',
      result: { action: 'accept', content: {}, _meta: null },
    }
  }
  // URL-mode elicitations cannot be completed without an interactive browser prompt;
  // per Codex app-server schema / T3 Code, return `cancel` for URL mode and `decline` for rejected forms.
  const mode = asString(asRecord(params)?.mode)
  return {
    choice: 'deny',
    result: { action: mode === 'url' ? 'cancel' : 'decline', content: null, _meta: null },
  }
}

function chooseUserInputResponse(
  params: unknown,
  isAllowedHostToolCall: boolean,
): CodexApprovalDecision {
  const rawQuestions = asRecord(params)?.questions
  const questions = Array.isArray(rawQuestions) ? rawQuestions : []
  const answer = isAllowedHostToolCall ? 'Allow' : '__codex_mcp_decline__'
  const answers = Object.fromEntries(
    questions.flatMap((question) => {
      const id = asString(asRecord(question)?.id)
      return id === undefined ? [] : [[id, { answers: [answer] }]]
    }),
  )
  return {
    choice: isAllowedHostToolCall ? 'allow-host-tool' : 'deny',
    result: { answers },
  }
}

function chooseFileChangeApproval(accessLevel: AccessLevel): CodexApprovalDecision {
  if (accessLevel === 'full-access') {
    return { choice: 'allow-file-change', result: { decision: 'acceptForSession' } }
  }
  if (accessLevel === 'auto-accept-edits') {
    return { choice: 'allow-file-change', result: { decision: 'accept' } }
  }
  return { choice: 'deny', result: { decision: 'decline' } }
}

function chooseCommandApproval(accessLevel: AccessLevel): CodexApprovalDecision {
  const fullAccess = accessLevel === 'full-access'
  return {
    choice: fullAccess ? 'allow-full-access' : 'deny',
    result: { decision: fullAccess ? 'acceptForSession' : 'decline' },
  }
}

function chooseLegacyPatchApproval(accessLevel: AccessLevel): CodexApprovalDecision {
  if (accessLevel === 'full-access') {
    return { choice: 'allow-file-change', result: { decision: 'approved_for_session' } }
  }
  if (accessLevel === 'auto-accept-edits') {
    return { choice: 'allow-file-change', result: { decision: 'approved' } }
  }
  return { choice: 'deny', result: { decision: 'denied' } }
}

function chooseLegacyCommandApproval(accessLevel: AccessLevel): CodexApprovalDecision {
  const fullAccess = accessLevel === 'full-access'
  return {
    choice: fullAccess ? 'allow-full-access' : 'deny',
    result: { decision: fullAccess ? 'approved_for_session' : 'denied' },
  }
}

function choosePermissionsApproval(
  params: unknown,
  accessLevel: AccessLevel,
): CodexApprovalDecision {
  const fullAccess = accessLevel === 'full-access'
  const permissions = asRecord(asRecord(params)?.permissions) ?? {}
  return {
    choice: fullAccess ? 'allow-full-access' : 'deny',
    result: {
      permissions: fullAccess ? permissions : {},
      scope: fullAccess ? 'session' : 'turn',
    },
  }
}

/**
 * Resolves Codex app-server approval requests (both v2 `item/*` and legacy
 * `execCommandApproval`/`applyPatchApproval` methods).
 */
export function chooseCodexApprovalResponse(
  method: string,
  params: unknown,
  accessLevel: AccessLevel,
  isAllowedHostToolCall = false,
  hostMcpServerName?: string,
): CodexApprovalDecision | undefined {
  switch (method) {
    case CODEX_MCP_ELICITATION_METHOD:
      return chooseMcpElicitationResponse(params, hostMcpServerName)
    case 'item/tool/requestUserInput':
      return chooseUserInputResponse(params, isAllowedHostToolCall)
    case 'item/fileChange/requestApproval':
      return chooseFileChangeApproval(accessLevel)
    case 'item/commandExecution/requestApproval':
      return chooseCommandApproval(accessLevel)
    case 'item/permissions/requestApproval':
      return choosePermissionsApproval(params, accessLevel)
    case 'execCommandApproval':
      return chooseLegacyCommandApproval(accessLevel)
    case 'applyPatchApproval':
      return chooseLegacyPatchApproval(accessLevel)
    default:
      return undefined
  }
}
