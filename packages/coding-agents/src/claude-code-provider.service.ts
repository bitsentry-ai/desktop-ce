import {
  DEFAULT_CLAUDE_CODE_ACCESS_LEVEL,
  __setLoadClaudeSdkQueryForTests,
  adaptClaudeAgentSdkQuery,
  createClaudePromptStream,
  executeClaudeCode as runClaudeCodeEngine,
  normalizeClaudeEffort,
  resolveDefaultClaudeAllowedTools,
  type ClaudeCodeAccessLevel,
  type ClaudeCodeEffortLevel,
  type ClaudePromptMessage,
  type ClaudeSdkQuery,
  type ClaudeSdkSession,
} from '@bitsentry-ce/agent-providers/claude'
import type { ProviderDebugRecorder } from '@bitsentry-ce/agent-providers'
import type { ZodRawShape } from 'zod'
import type { McpSdkServerConfigWithInstance, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { JsonObject } from './json.types.js'
import {
  getHostTools,
  type HostToolContext,
} from '@bitsentry-ce/core/features/agent-runtime'
import { HOST_MCP_SERVER_NAME } from './host-mcp-server.service.js'
import { callHostTool, hostToolCatalogFor } from './host-tool-core.js'
import { createClaudeCodeSubscriptionEnv } from './createClaudeCodeSubscriptionEnv.js'
import { codingAgentsLogger as log } from './logger.js'
import { buildRunbookOnlyScope, scopeOptionsFor } from './runbook-only-scope.js'
import type { LocalAiExecutionResult, LocalAiStreamDelta } from './types.js'

export {
  DEFAULT_CLAUDE_CODE_ACCESS_LEVEL,
  __setLoadClaudeSdkQueryForTests,
  createClaudePromptStream,
  normalizeClaudeEffort,
  type ClaudeCodeAccessLevel,
  type ClaudeCodeEffortLevel,
  type ClaudePromptMessage,
  type ClaudeSdkQuery,
  type ClaudeSdkSession,
}

export type { ClaudeCodeQueryOptions } from '@bitsentry-ce/agent-providers/claude'

export interface ClaudeCodeExecutionOptions {
  prompt: string
  binaryPath: string
  abortController: AbortController
  cwd?: string
  model?: string
  accessLevel?: ClaudeCodeAccessLevel
  maxTurns?: number
  effort?: string
  contextWindow?: string
  allowedTools?: string[]
  hostToolContext?: HostToolContext
  systemPrompt?: string
  onDelta?: (delta: LocalAiStreamDelta) => void
  debug?: ProviderDebugRecorder
}

export const CLAUDE_HOST_MCP_ALLOWED_TOOLS = getHostTools().map(
  (toolDefinition) => `mcp__${HOST_MCP_SERVER_NAME}__${toolDefinition.name}`,
)

export function resolveClaudeAllowedTools(
  accessLevel: ClaudeCodeAccessLevel,
  includeHostTools: boolean,
  explicitlyAllowedTools?: string[],
  hostToolNames?: readonly string[],
): string[] | undefined {
  const allowedTools = explicitlyAllowedTools ?? resolveDefaultClaudeAllowedTools(accessLevel)
  if (!includeHostTools) return allowedTools
  if (hostToolNames === undefined) return [...CLAUDE_HOST_MCP_ALLOWED_TOOLS]
  return hostToolNames.map((toolName) => `mcp__${HOST_MCP_SERVER_NAME}__${toolName}`)
}

export type ClaudeSdkMcpServerFactory = {
  createSdkMcpServer(options: {
    name: string
    version?: string
    tools?: SdkMcpToolDefinition[]
    alwaysLoad?: boolean
  }): McpSdkServerConfigWithInstance
  tool(
    name: string,
    description: string,
    inputSchema: ZodRawShape,
    handler: (args: JsonObject) => Promise<{
      content: Array<{ type: 'text'; text: string }>
      isError?: boolean
    }>,
  ): SdkMcpToolDefinition
}

let testClaudeSdkMcpServerFactory: ClaudeSdkMcpServerFactory | undefined

export function __setClaudeSdkMcpServerFactoryForTests(
  factory: ClaudeSdkMcpServerFactory | undefined,
): void {
  testClaudeSdkMcpServerFactory = factory
}

function isClaudeSdkMcpServerFactory(value: unknown): value is ClaudeSdkMcpServerFactory {
  return value !== null && typeof value === 'object' &&
    'tool' in value && typeof value.tool === 'function' &&
    'createSdkMcpServer' in value && typeof value.createSdkMcpServer === 'function'
}

async function createClaudeHostMcpServer(
  context: HostToolContext,
): Promise<{ server: McpSdkServerConfigWithInstance; toolNames: readonly string[] }> {
  const sdkModule: unknown = testClaudeSdkMcpServerFactory ?? await import('@anthropic-ai/claude-agent-sdk')
  if (!isClaudeSdkMcpServerFactory(sdkModule)) {
    throw new Error('The Claude Agent SDK does not provide its MCP server factory.')
  }
  const sdk = sdkModule
  const hostTools = [...hostToolCatalogFor(context).tools.values()]
  const toolNames = hostTools.map((hostTool) => hostTool.name)
  const tools = hostTools.map((hostTool) => sdk.tool(
    hostTool.name,
    hostTool.description,
    hostTool.schema.shape,
    async (args) => await callHostTool(context, undefined, hostTool.name, args),
  ))
  log.info('[claude-code-provider] configured host tools', {
    agentSessionId: context.session.id,
    toolNames,
  })
  return {
    server: sdk.createSdkMcpServer({
      name: HOST_MCP_SERVER_NAME,
      version: '1.0.0',
      tools,
      alwaysLoad: true,
    }),
    toolNames,
  }
}

const RESTRICTED_INCIDENT_TOOL_MESSAGE =
  'This incident chat can only use BitSentry runbook tools. You cannot directly use shell, file, or web tools here, but you can propose operator-reviewed runbooks that contain those actions.'

const RESTRICTED_RUNBOOK_STEP_TOOL_MESSAGE =
  'This runbook step can only use BitSentry external MCP tools. You cannot directly use built-in shell, file, or web tools here.'

async function loadDesktopClaudeSdkQuery(): Promise<ClaudeSdkQuery> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  return adaptClaudeAgentSdkQuery(sdk.query)
}

export async function executeClaudeCode(
  options: ClaudeCodeExecutionOptions,
): Promise<LocalAiExecutionResult> {
  const effectiveAccessLevel = options.accessLevel ?? DEFAULT_CLAUDE_CODE_ACCESS_LEVEL
  let mcpResult: { server: McpSdkServerConfigWithInstance; toolNames: readonly string[] } | undefined
  if (options.hostToolContext !== undefined) {
    mcpResult = await createClaudeHostMcpServer(options.hostToolContext)
  }
  const allowedTools = resolveClaudeAllowedTools(
    effectiveAccessLevel,
    mcpResult !== undefined,
    options.allowedTools,
    mcpResult?.toolNames,
  )
  let runbookOnlyScope: string | undefined
  if (mcpResult !== undefined) {
    runbookOnlyScope = buildRunbookOnlyScope(
      scopeOptionsFor(options.hostToolContext?.session, options.hostToolContext),
    )
  }
  const systemPrompt = [options.systemPrompt, runbookOnlyScope]
    .filter((segment): segment is string => segment !== undefined && segment.trim().length > 0)
    .join('\n\n')
  let restrictedToolDeniedMessage: string | undefined
  if (options.hostToolContext !== undefined) {
    restrictedToolDeniedMessage = RESTRICTED_INCIDENT_TOOL_MESSAGE
    if (options.hostToolContext.toolProfile === 'runbook_step') {
      restrictedToolDeniedMessage = RESTRICTED_RUNBOOK_STEP_TOOL_MESSAGE
    }
  }

  return runClaudeCodeEngine({
    prompt: options.prompt,
    binaryPath: options.binaryPath,
    abortController: options.abortController,
    // Keep incident chats in a neutral scratch directory (engine creates & cleans it when cwd is undefined).
    cwd: mcpResult === undefined ? options.cwd : undefined,
    model: options.model,
    accessLevel: effectiveAccessLevel,
    maxTurns: options.maxTurns,
    effort: options.effort,
    contextWindow: options.contextWindow,
    allowedTools,
    mcpServers: mcpResult === undefined ? undefined : { [HOST_MCP_SERVER_NAME]: mcpResult.server },
    restrictToMcpTools: mcpResult !== undefined,
    systemPrompt: systemPrompt.length > 0 ? systemPrompt : undefined,
    restrictedToolDeniedMessage,
    env: createClaudeCodeSubscriptionEnv(process.env),
    loadQuery: loadDesktopClaudeSdkQuery,
    onDelta: options.onDelta,
    debug: options.debug,
  })
}
