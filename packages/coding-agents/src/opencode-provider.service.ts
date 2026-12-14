import {
  buildOpenCodeHostToolPermissions,
  createOpenCodePermissionEnv,
  executeOpenCode as executeOpenCodeEngine,
  type OpenCode2TransportMode,
} from '@bitsentry-ce/agent-providers/opencode'
import { getHostTools } from '@bitsentry-ce/core/features/agent-runtime'
import type { AccessLevel } from '@bitsentry-ce/agent-providers'
import { HOST_MCP_SERVER_NAME, type HostMcpEndpoint } from './host-mcp-server.service.js'
import './logger.js'
import { runbookScopeFormatter } from './runbook-only-scope.js'
import type { CodingAgentsDebugRecorder } from './coding-agents-debug-recorder.js'
import type { LocalAiExecutionResult, LocalAiStreamDelta } from './types.js'

export { createOpenCodePermissionEnv, type OpenCode2TransportMode }

export interface OpenCodeExecutionOptions {
  prompt: string
  binaryPath: string
  abortController: AbortController
  cwd?: string
  model?: string
  accessLevel?: AccessLevel
  traitValues?: Record<string, string | boolean>
  opencodeArgs?: string[]
  mcpEndpoint?: HostMcpEndpoint
  transport?: OpenCode2TransportMode
  onDelta?: (delta: LocalAiStreamDelta) => void
  debug?: CodingAgentsDebugRecorder
}

export function getOpenCodeHostToolPermissions(): Record<string, 'allow'> {
  return buildOpenCodeHostToolPermissions(
    HOST_MCP_SERVER_NAME,
    getHostTools().map((tool) => tool.name),
  )
}

export async function executeOpenCode(
  options: OpenCodeExecutionOptions,
): Promise<LocalAiExecutionResult> {
  return executeOpenCodeEngine({
    prompt: options.prompt,
    binaryPath: options.binaryPath,
    abortController: options.abortController,
    cwd: options.cwd,
    model: options.model,
    accessLevel: options.accessLevel,
    traitValues: options.traitValues,
    opencodeArgs: options.opencodeArgs,
    mcpEndpoint: options.mcpEndpoint,
    hostMcpServerName: HOST_MCP_SERVER_NAME,
    hostToolNames: getHostTools().map((tool) => tool.name),
    formatPrompt: runbookScopeFormatter(options.mcpEndpoint),
    transport: options.transport,
    onDelta: options.onDelta,
    debug: options.debug,
  })
}
