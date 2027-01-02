import type { AcpPermissionRequestInfo } from '@bitsentry-ce/agent-providers/acp'
import {
  antigravityMcpToolTarget,
  executeAntigravity as executeAntigravityEngine,
} from '@bitsentry-ce/agent-providers/antigravity'
import { resolveCatalogModelId } from '@bitsentry-ce/core/features/llm/modelCatalog'
import type { AccessLevel } from '@bitsentry-ce/agent-providers'
import { HOST_MCP_SERVER_NAME, type HostMcpEndpoint } from './host-mcp-server.service.js'
import { codingAgentsLogger as log } from './logger.js'
import { hostToolNamesOf, runbookScopeFormatter } from './runbook-only-scope.js'
import type { LocalAiExecutionResult, LocalAiStreamDelta } from './types.js'

export interface AntigravityExecutionOptions {
  prompt: string
  binaryPath: string
  abortController: AbortController
  cwd?: string
  model?: string
  accessLevel?: AccessLevel
  traitValues?: Record<string, string | boolean>
  mcpEndpoint?: HostMcpEndpoint
  onDelta?: (delta: LocalAiStreamDelta) => void
}

/** Whether an Antigravity permission request calls one of BitSentry's active host tools, which Safe Tools may run. */
export function isAntigravityHostToolCall(
  request: AcpPermissionRequestInfo,
  allowedToolNames = hostToolNamesOf(undefined),
): boolean {
  const target = antigravityMcpToolTarget(request)
  if (target === undefined) return false
  return target.serverName === HOST_MCP_SERVER_NAME && allowedToolNames.includes(target.toolName)
}

/** Runs one Antigravity turn with BitSentry's host tools, model catalog and runbook scope. */
export async function executeAntigravity(
  options: AntigravityExecutionOptions,
): Promise<LocalAiExecutionResult> {
  const toolNames = hostToolNamesOf(options.mcpEndpoint)
  if (options.mcpEndpoint !== undefined) {
    log.info('[antigravity-provider] configured host tools', {
      agentSessionId: options.mcpEndpoint.agentSessionId,
      toolNames,
    })
  }

  let model: string | undefined
  if (options.model !== undefined) model = resolveCatalogModelId('antigravity', options.model) ?? options.model

  return executeAntigravityEngine({
    prompt: options.prompt,
    binaryPath: options.binaryPath,
    abortController: options.abortController,
    cwd: options.cwd,
    model,
    accessLevel: options.accessLevel,
    traitValues: options.traitValues,
    mcpEndpoint: options.mcpEndpoint,
    hostMcpServerName: HOST_MCP_SERVER_NAME,
    isAllowedHostToolCall: (request) => isAntigravityHostToolCall(request, toolNames),
    formatPrompt: runbookScopeFormatter(options.mcpEndpoint),
    onDelta: options.onDelta,
  })
}
