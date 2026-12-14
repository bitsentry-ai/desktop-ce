import type { AcpPermissionRequestInfo } from '@bitsentry-ce/agent-providers/acp'
import {
  antigravityMcpToolTarget,
  executeAntigravity as executeAntigravityEngine,
} from '@bitsentry-ce/agent-providers/antigravity'
import { resolveCatalogModelId } from '@bitsentry-ce/core/features/llm/modelCatalog'
import { getHostTools } from '@bitsentry-ce/core/features/agent-runtime'
import type { AccessLevel } from '@bitsentry-ce/agent-providers'
import { HOST_MCP_SERVER_NAME, type HostMcpEndpoint } from './host-mcp-server.service.js'
import { codingAgentsLogger as log } from './logger.js'
import { runbookScopeFormatter } from './runbook-only-scope.js'
import type { CodingAgentsDebugRecorder } from './coding-agents-debug-recorder.js'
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
  debug?: CodingAgentsDebugRecorder
}

const HOST_TOOL_NAMES: ReadonlySet<string> = new Set(getHostTools().map((tool) => tool.name))

/** Whether an Antigravity permission request calls one of BitSentry's own host tools, which Safe Tools may run. */
export function isAntigravityHostToolCall(request: AcpPermissionRequestInfo): boolean {
  const target = antigravityMcpToolTarget(request)
  if (target === undefined) return false
  return target.serverName === HOST_MCP_SERVER_NAME && HOST_TOOL_NAMES.has(target.toolName)
}

/** Runs one Antigravity turn with BitSentry's host tools, model catalog and runbook scope. */
export async function executeAntigravity(
  options: AntigravityExecutionOptions,
): Promise<LocalAiExecutionResult> {
  if (options.mcpEndpoint !== undefined) {
    log.info('[antigravity-provider] configured host tools', {
      agentSessionId: options.mcpEndpoint.agentSessionId,
      toolNames: getHostTools().map((hostTool) => hostTool.name),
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
    isAllowedHostToolCall: isAntigravityHostToolCall,
    formatPrompt: runbookScopeFormatter(options.mcpEndpoint),
    onDelta: options.onDelta,
    debug: options.debug,
  })
}
