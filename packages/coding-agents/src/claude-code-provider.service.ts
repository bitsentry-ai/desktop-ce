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
import type { ZodRawShape } from 'zod'
import type { McpSdkServerConfigWithInstance, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { JsonObject } from './json.types.js'
import {
  getHostTools,
  type HostToolContext,
} from '@bitsentry-ce/core/features/agent-runtime'
import type { CodingAgentsDebugRecorder } from './coding-agents-debug-recorder.js'
import { HOST_MCP_SERVER_NAME } from './host-mcp-server.service.js'
import { createHostToolCore } from './createHostToolCore.js'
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
  debug?: CodingAgentsDebugRecorder
}

export const CLAUDE_HOST_MCP_ALLOWED_TOOLS = getHostTools().map(
  (toolDefinition) => `mcp__${HOST_MCP_SERVER_NAME}__${toolDefinition.name}`,
)

export function resolveClaudeAllowedTools(
  accessLevel: ClaudeCodeAccessLevel,
  includeHostTools: boolean,
  explicitlyAllowedTools?: string[],
): string[] | undefined {
  const allowedTools = explicitlyAllowedTools ?? resolveDefaultClaudeAllowedTools(accessLevel)
  return includeHostTools ? [...CLAUDE_HOST_MCP_ALLOWED_TOOLS] : allowedTools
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

async function createClaudeHostMcpServer(context: HostToolContext): Promise<McpSdkServerConfigWithInstance> {
  const sdkModule: unknown = testClaudeSdkMcpServerFactory ?? await import('@anthropic-ai/claude-agent-sdk')
  if (!isClaudeSdkMcpServerFactory(sdkModule)) {
    throw new Error('The Claude Agent SDK does not provide its MCP server factory.')
  }
  const sdk = sdkModule
  const hostTools = createHostToolCore(context)
  const tools = hostTools.tools.map((hostTool) => sdk.tool(
    hostTool.name,
    hostTool.description,
    hostTools.inputSchemaFor(hostTool).shape,
    async (args) => await hostTools.call(hostTool.name, args),
  ))
  log.info('[claude-code-provider] configured host tools', {
    agentSessionId: context.session.id,
    toolNames: hostTools.tools.map((hostTool) => hostTool.name),
  })
  return sdk.createSdkMcpServer({
    name: HOST_MCP_SERVER_NAME,
    version: '1.0.0',
    tools,
    alwaysLoad: true,
  })
}

const RESTRICTED_INCIDENT_TOOL_MESSAGE =
  'This incident chat can only use BitSentry runbook tools. You cannot directly use shell, file, or web tools here, but you can propose operator-reviewed runbooks that contain those actions.'

async function loadDesktopClaudeSdkQuery(): Promise<ClaudeSdkQuery> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  return adaptClaudeAgentSdkQuery(sdk.query)
}

export async function executeClaudeCode(
  options: ClaudeCodeExecutionOptions,
): Promise<LocalAiExecutionResult> {
  const effectiveAccessLevel = options.accessLevel ?? DEFAULT_CLAUDE_CODE_ACCESS_LEVEL
  let mcpServer: McpSdkServerConfigWithInstance | undefined
  if (options.hostToolContext !== undefined) {
    mcpServer = await createClaudeHostMcpServer(options.hostToolContext)
  }
  const allowedTools = resolveClaudeAllowedTools(
    effectiveAccessLevel,
    mcpServer !== undefined,
    options.allowedTools,
  )
  let runbookOnlyScope: string | undefined
  if (mcpServer !== undefined) {
    runbookOnlyScope = buildRunbookOnlyScope(scopeOptionsFor(options.hostToolContext?.session))
  }
  const systemPrompt = [options.systemPrompt, runbookOnlyScope]
    .filter((segment): segment is string => segment !== undefined && segment.trim().length > 0)
    .join('\n\n')

  return runClaudeCodeEngine({
    prompt: options.prompt,
    binaryPath: options.binaryPath,
    abortController: options.abortController,
    // Keep incident chats in a neutral scratch directory (engine creates & cleans it when cwd is undefined).
    cwd: mcpServer === undefined ? options.cwd : undefined,
    model: options.model,
    accessLevel: effectiveAccessLevel,
    maxTurns: options.maxTurns,
    effort: options.effort,
    contextWindow: options.contextWindow,
    allowedTools,
    mcpServers: mcpServer === undefined ? undefined : { [HOST_MCP_SERVER_NAME]: mcpServer },
    restrictToMcpTools: mcpServer !== undefined,
    systemPrompt: systemPrompt.length > 0 ? systemPrompt : undefined,
    restrictedToolDeniedMessage:
      options.hostToolContext === undefined ? undefined : RESTRICTED_INCIDENT_TOOL_MESSAGE,
    env: createClaudeCodeSubscriptionEnv(process.env),
    loadQuery: loadDesktopClaudeSdkQuery,
    onDelta: options.onDelta,
    debug: options.debug,
  })
}
