import type { JsonInputObject, JsonObject } from './json.types.js'
import {
  executeHostTool,
  getHostTools,
  type HostToolContext,
  type HostToolEvent,
  type HostToolSpec,
} from '@bitsentry-ce/core/features/agent-runtime'
import { wrapUntrustedPromptData } from '@bitsentry-ce/core/shared/untrusted-prompt-data'
import { z } from 'zod'

interface HostToolCallResult extends JsonInputObject {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

type HostToolDefinition = HostToolSpec<unknown>

export interface HostToolCore {
  readonly tools: readonly HostToolDefinition[]
  inputSchemaFor(tool: HostToolDefinition): z.ZodObject<z.ZodRawShape>
  call(name: string, args: unknown): Promise<HostToolCallResult>
}

export function createHostToolCore(
  context: HostToolContext,
  onToolEvent?: (event: HostToolEvent) => void,
  contextId?: string,
): HostToolCore {
  const contextIdSchema = z.string().min(1).describe(
    'Omit contextId. The BitSentry MCP shim injects the scoped context handle automatically.',
  )
  const inputSchemaFor = (tool: HostToolDefinition): z.ZodObject<z.ZodRawShape> => {
    const schema = tool.providerArgsSchema ?? tool.argsSchema
    if (contextId === undefined) return schema
    return schema.extend({
      contextId: contextIdSchema.optional(),
    })
  }

  return {
    tools: getHostTools(),
    inputSchemaFor,
    async call(name: string, args: unknown): Promise<HostToolCallResult> {
      const tool = getHostTools().find((candidate) => candidate.name === name)
      let argsRecord: JsonObject | null = null
      if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
        argsRecord = args as JsonObject
      }
      let suppliedContextId: unknown
      if (argsRecord !== null) {
        suppliedContextId = argsRecord.contextId
      }
      if (contextId !== undefined && tool !== undefined && suppliedContextId !== undefined && suppliedContextId !== contextId) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 'INVALID_CONTEXT_HANDLE',
              message: 'The contextId is not authorised for this host-tool session. Omit contextId so the BitSentry MCP shim can inject the scoped handle.',
            }),
          }],
          isError: true,
        }
      }
      let toolArgs = args
      if (argsRecord !== null) {
        toolArgs = Object.fromEntries(
          Object.entries(argsRecord).filter(([key]) => key !== 'contextId'),
        )
      }
      const result = await executeHostTool({
        ...context,
        onToolEvent: (event) => {
          onToolEvent?.(event)
          context.onToolEvent?.(event)
        },
      }, name, toolArgs)
      const rawText = result?.error ?? result?.output ?? 'Host tool completed without output.'
      let text = rawText
      if (contextId !== undefined) {
        try {
          const payload = JSON.parse(rawText) as unknown
          if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
            text = JSON.stringify({ contextId, ...payload }, null, 2)
          }
        } catch {
          // Tool output that is not a JSON object cannot carry a structured handle.
        }
      }
      return {
        content: [{ type: 'text', text: wrapUntrustedPromptData(text) }],
        ...(result?.error !== undefined ? { isError: true } : {}),
      }
    },
  }
}
