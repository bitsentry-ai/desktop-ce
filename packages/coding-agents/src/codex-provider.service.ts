import {
  codexStreamDeltasFromNotification,
  executeCodex as executeCodexEngine,
  normalizeCodexExecutionError,
} from '@bitsentry-ce/agent-providers/codex'
import type { AccessLevel, ProviderDebugRecorder } from '@bitsentry-ce/agent-providers'
import { HOST_MCP_SERVER_NAME, type HostMcpEndpoint } from './host-mcp-server.service.js'
import { codingAgentsLogger as log } from './logger.js'
import { buildRunbookOnlyScope, hostToolNamesOf } from './runbook-only-scope.js'
import type { JsonObject } from './json.types.js'
import type { LocalAiExecutionResult, LocalAiStreamDelta } from './types.js'

export {
  codexStreamDeltasFromNotification,
  normalizeCodexExecutionError,
}

export interface CodexExecutionOptions {
  prompt: string
  binaryPath: string
  abortController: AbortController
  cwd?: string
  model?: string
  accessLevel?: AccessLevel
  traitValues?: Record<string, string | boolean>
  codexArgs?: string[]
  mcpEndpoint?: HostMcpEndpoint
  onDelta?: (delta: LocalAiStreamDelta) => void
  debug?: ProviderDebugRecorder
  systemPrompt?: string
}

export function isBitsentryMcpToolItem(
  item: JsonObject | undefined,
  allowedToolNames: readonly string[],
): boolean {
  if (item?.type !== 'mcpToolCall') return false
  if (item.server !== HOST_MCP_SERVER_NAME) return false
  return typeof item.tool === 'string' && allowedToolNames.includes(item.tool)
}

function buildIsolatedBaseInstructions(
  systemPrompt: string | undefined,
  mcpEndpoint: HostMcpEndpoint | undefined,
): string | undefined {
  if (mcpEndpoint === undefined) return undefined
  return [systemPrompt, buildRunbookOnlyScope(mcpEndpoint.scopeOptions)]
    .filter((segment): segment is string => segment !== undefined && segment.trim().length > 0)
    .join('\n\n')
}

export async function executeCodex(
  options: CodexExecutionOptions,
): Promise<LocalAiExecutionResult> {
  const mcpEndpoint = options.mcpEndpoint
  const toolNames = hostToolNamesOf(mcpEndpoint)
  const isolatedBaseInstructions = buildIsolatedBaseInstructions(options.systemPrompt, mcpEndpoint)

  if (mcpEndpoint !== undefined) {
    log.info('[codex-provider] configured host tools', {
      agentSessionId: mcpEndpoint.agentSessionId,
      toolNames,
    })
  }

  return executeCodexEngine({
    prompt: options.prompt,
    binaryPath: options.binaryPath,
    abortController: options.abortController,
    cwd: options.cwd,
    model: options.model,
    accessLevel: options.accessLevel,
    traitValues: options.traitValues,
    codexArgs: options.codexArgs,
    mcpEndpoint,
    hostMcpServerName: HOST_MCP_SERVER_NAME,
    isAllowedHostMcpToolItem: (item) => isBitsentryMcpToolItem(item, toolNames),
    isolatedBaseInstructions,
    systemPrompt: options.systemPrompt,
    onDelta: options.onDelta,
    debug: options.debug,
  })
}
