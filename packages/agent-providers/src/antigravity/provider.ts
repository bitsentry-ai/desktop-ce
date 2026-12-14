import os from 'os'
import path from 'path'
import { AcpClient } from '../acp/client.js'
import { isAcpAuthRequiredError } from '../acp/errors.js'
import type { AcpPermissionRequestInfo } from '../acp/policy.js'
import { AcpSessionRuntime } from '../acp/runtime.js'
import type { AcpClientInfo } from '../acp/types.js'
import { agentProvidersLogger as log } from '../logger.js'
import { sanitizeStderrTail } from '../process/stderr.js'
import {
  asString,
  getErrorMessage,
  resolveAccessLevel,
  type AccessLevel,
  type McpServerConfig,
  type ProviderDebugRecorder,
  type ProviderExecutionResult,
  type ProviderMcpEndpoint,
  type ProviderStreamDelta,
  type ProviderTokenUsage,
} from '../types.js'
import { createIsolatedAntigravityHome } from './create-isolated-antigravity-home.js'
import { createAssistantTextJoiner } from '../create-assistant-text-joiner.js'

const MAX_OUTPUT_LENGTH = 50_000
const ANTIGRAVITY_INITIALIZE_TIMEOUT_MS = 15_000
const ANTIGRAVITY_SETUP_REQUEST_TIMEOUT_MS = 30_000
const ANTIGRAVITY_MCP_TOOL_CALL_NAME = 'call_mcp_tool'
const ANTIGRAVITY_NOT_SIGNED_IN_MESSAGE = 'Antigravity is not signed in. Run `agy login` and try again.'
const ANTIGRAVITY_DEFAULT_CLIENT_INFO: AcpClientInfo = {
  name: 'bitsentry_desktop',
  title: 'BitSentry Desktop',
  version: '0.1.0',
}

export interface AntigravityAcpClientOptions {
  /** Antigravity's config folder for this run (`--gemini-dir`). */
  geminiDir: string
  requestTimeoutMs?: number | null
  env?: NodeJS.ProcessEnv
}

/** Spawns `agy acp` against the given config folder, over the generic ACP client. */
export class AntigravityAcpClient extends AcpClient {
  constructor(binaryPath: string, cwd: string, options: AntigravityAcpClientOptions) {
    super({
      command: binaryPath,
      args: ['acp', '--gemini-dir', options.geminiDir],
      cwd,
      env: options.env,
      requestTimeoutMs: options.requestTimeoutMs ?? ANTIGRAVITY_SETUP_REQUEST_TIMEOUT_MS,
      stderrLabel: 'Antigravity ACP',
    })
  }
}

export interface AntigravityMcpToolTarget {
  serverName: string
  toolName: string
}

/**
 * The MCP server and tool an Antigravity permission request is for. Antigravity routes every MCP call through its
 * `call_mcp_tool` tool and names the target in `rawInput.ServerName` and `rawInput.ToolName`.
 */
export function antigravityMcpToolTarget(request: AcpPermissionRequestInfo): AntigravityMcpToolTarget | undefined {
  if (request.name !== ANTIGRAVITY_MCP_TOOL_CALL_NAME) return undefined
  const serverName = asString(request.rawInput?.ServerName)
  const toolName = asString(request.rawInput?.ToolName)
  if (serverName === undefined || toolName === undefined) return undefined
  return { serverName, toolName }
}

export interface AntigravityExecutionOptions {
  prompt: string
  binaryPath: string
  abortController: AbortController
  cwd?: string
  /** Antigravity model id, such as `gemini-4-neon` or `claude-sonnet-5-5`. */
  model?: string
  accessLevel?: AccessLevel
  traitValues?: Record<string, string | boolean>
  mcpEndpoint?: ProviderMcpEndpoint
  /** Name under which `mcpEndpoint` is registered in ACP `mcpServers` (default: 'bitsentry'). */
  hostMcpServerName?: string
  /** Identifies the host MCP tool calls that Safe Tools may run. */
  isAllowedHostToolCall?: (request: AcpPermissionRequestInfo) => boolean
  /** Optional prompt transformer for adding host scope/guardrails. */
  formatPrompt?: (prompt: string) => string
  /** Optional workspace roots; when set, edits outside roots are rejected at `auto-accept-edits`. */
  workspaceRoots?: readonly string[]
  clientInfo?: AcpClientInfo
  onDelta?: (delta: ProviderStreamDelta) => void
  debug?: ProviderDebugRecorder
}

function hostMcpServers(endpoint: ProviderMcpEndpoint | undefined, hostMcpServerName: string): McpServerConfig[] {
  if (endpoint === undefined) return []
  return [
    {
      type: 'stdio',
      name: hostMcpServerName,
      command: endpoint.command,
      args: endpoint.args,
      env: endpoint.env,
    },
  ]
}

function describeFailure(error: unknown, stderrTail: string): string {
  if (isAcpAuthRequiredError(error)) return ANTIGRAVITY_NOT_SIGNED_IN_MESSAGE
  const message = getErrorMessage(error)
  const sanitized = sanitizeStderrTail(stderrTail)
  if (sanitized === '' || message.includes('Antigravity ACP stderr:')) return message
  return `${message}\nAntigravity stderr:\n${sanitized}`
}

function finalizePromptResult(params: {
  promptResult: { stopReason: string; error?: string }
  output: string
  sessionId: string
  tokenUsage: ProviderTokenUsage | undefined
  accessLevel: AccessLevel
  options: AntigravityExecutionOptions
}): ProviderExecutionResult {
  const { promptResult, output, sessionId, tokenUsage, accessLevel, options } = params
  if (promptResult.stopReason === 'cancelled' || options.abortController.signal.aborted) {
    options.onDelta?.({ type: 'status', status: 'cancelled' })
    return { output, sessionId, exitCode: -1, tokenUsage }
  }

  if (promptResult.stopReason !== 'end_turn') {
    options.debug?.recordAnomaly('antigravity.completed_with_non_end_turn_stop_reason', {
      provider: 'antigravity',
      accessLevel,
      sessionId,
      stopReason: promptResult.stopReason,
    })
  }

  if (promptResult.error !== undefined && output.trim().length === 0) {
    options.onDelta?.({ type: 'status', status: 'failed' })
    throw new Error(promptResult.error)
  }

  options.onDelta?.({ type: 'status', status: 'completed' })
  return {
    output,
    sessionId,
    tokenUsage,
    ...(promptResult.error === undefined ? {} : { error: promptResult.error }),
  }
}

/**
 * Runs one Antigravity turn over `agy acp` in an isolated config folder (see `createIsolatedAntigravityHome`). The
 * requested model must apply, or the turn stops before the prompt is sent: Antigravity would otherwise answer with its
 * default model. Passive runs never start a sign-in; a signed-out CLI fails with the `agy login` instruction.
 */
export async function executeAntigravity(
  options: AntigravityExecutionOptions,
): Promise<ProviderExecutionResult> {
  if (options.abortController.signal.aborted) {
    return { output: '', exitCode: -1 }
  }

  const cwd = path.resolve(options.cwd ?? os.tmpdir())
  const accessLevel = resolveAccessLevel(options.accessLevel, options.mcpEndpoint !== undefined)
  const hostMcpServerName = options.hostMcpServerName ?? 'bitsentry'
  const isolatedHome = await createIsolatedAntigravityHome()
  const client = new AntigravityAcpClient(options.binaryPath, cwd, { geminiDir: isolatedHome.geminiDir })

  let output = ''
  let sessionId: string | undefined
  let tokenUsage: ProviderTokenUsage | undefined

  const textJoiner = createAssistantTextJoiner()
  const handleStreamDelta = (delta: ProviderStreamDelta): void => {
    if (delta.type === 'text' && delta.text !== undefined && delta.text.length > 0) {
      const text = textJoiner.join(delta.text)
      if (output.length < MAX_OUTPUT_LENGTH) {
        output = (output + text).slice(0, MAX_OUTPUT_LENGTH)
      }
      options.onDelta?.({ ...delta, text })
      return
    }
    if (delta.type === 'tool_start' || delta.type === 'tool_end' || delta.type === 'command_output') {
      textJoiner.startBlock()
    } else if (delta.type === 'token_usage') {
      tokenUsage = delta.tokenUsage
    }
    options.onDelta?.(delta)
  }

  const runtime = new AcpSessionRuntime({
    client,
    clientInfo: options.clientInfo ?? ANTIGRAVITY_DEFAULT_CLIENT_INFO,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    initializeTimeoutMs: ANTIGRAVITY_INITIALIZE_TIMEOUT_MS,
    allowAuthenticate: false,
    permissionPolicy: {
      accessLevel,
      isAllowedToolCall: options.isAllowedHostToolCall,
      workspaceRoots: options.workspaceRoots,
      customDecider: () =>
        options.abortController.signal.aborted ? { outcome: { outcome: 'cancelled' } } : undefined,
    },
    onStreamDelta: handleStreamDelta,
    onPermissionDecision: (info) => {
      log.info('[antigravity-provider] permission decision', {
        agentSessionId: options.mcpEndpoint?.agentSessionId ?? 'unknown',
        decision: info.decision,
        toolCallId: info.toolCallId ?? null,
        title: info.title ?? null,
        kind: info.kind ?? null,
      })
    },
  })

  const onSetupAbort = (): void => {
    void client.kill()
  }
  options.abortController.signal.addEventListener('abort', onSetupAbort, { once: true })

  try {
    options.onDelta?.({ type: 'status', status: 'started' })
    const session = await runtime.openSession({
      cwd,
      mcpServers: hostMcpServers(options.mcpEndpoint, hostMcpServerName),
      mode: 'new',
    })
    sessionId = session.sessionId

    if (options.model !== undefined && options.model.trim().length > 0) {
      const applied = await runtime.setModel(sessionId, options.model.trim())
      if (!applied.applied) {
        throw new Error(
          `Antigravity could not switch to the model "${options.model.trim()}", so nothing was sent. Pick another Antigravity model and try again.`,
        )
      }
    }

    const effort = options.traitValues?.effort
    if (typeof effort === 'string' && effort.length > 0) {
      await runtime.setEffort(sessionId, effort)
    }

    if (options.abortController.signal.aborted) {
      options.onDelta?.({ type: 'status', status: 'cancelled' })
      return { output, sessionId, exitCode: -1, tokenUsage }
    }

    options.abortController.signal.removeEventListener('abort', onSetupAbort)

    const promptResult = await runtime.prompt({
      sessionId,
      prompt: options.formatPrompt?.(options.prompt) ?? options.prompt,
      signal: options.abortController.signal,
      timeoutMs: null,
    })

    return finalizePromptResult({ promptResult, output, sessionId, tokenUsage, accessLevel, options })
  } catch (err: unknown) {
    if (options.abortController.signal.aborted) {
      options.onDelta?.({ type: 'status', status: 'cancelled' })
      return { output, sessionId, exitCode: -1, tokenUsage }
    }
    log.error('[antigravity-provider] Execution error:', err)
    options.onDelta?.({ type: 'status', status: 'failed' })
    throw new Error(describeFailure(err, client.getStderrTail()), { cause: err })
  } finally {
    options.abortController.signal.removeEventListener('abort', onSetupAbort)
    const stderrTail = client.getSanitizedStderrTail()
    if (stderrTail.length > 0) {
      log.warn('[antigravity-provider] subprocess stderr tail', {
        agentSessionId: options.mcpEndpoint?.agentSessionId ?? 'unknown',
        stderrTail,
      })
    }
    await runtime.dispose()
    await isolatedHome.dispose()
  }
}
