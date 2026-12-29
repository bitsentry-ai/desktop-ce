import type { JsonInputObject } from './json.types.js'
import {
  buildMcpGatewayHostTools,
  executeHostTool,
  getHostTools,
  type HostToolContext,
} from '@bitsentry-ce/core/features/agent-runtime'
import { isJsonInputObject } from '@bitsentry-ce/core/shared/json'
import { isRecord } from '@bitsentry-ce/core/shared/values'
import { wrapUntrustedPromptData } from '@bitsentry-ce/core/shared/untrusted-prompt-data'
import { z } from 'zod'

interface HostToolCallResult extends JsonInputObject {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

interface HostToolCoreTool {
  readonly name: string
  readonly description: string
  readonly schema: z.ZodObject<z.ZodRawShape>
  /** The same arguments with the optional `contextId` that the MCP shim adds. */
  readonly schemaWithContextId: z.ZodObject<z.ZodRawShape>
}

/** The tools of one session. Sessions with the same `signature` offer the same tools. */
export interface HostToolCatalog {
  readonly signature: string
  readonly tools: ReadonlyMap<string, HostToolCoreTool>
}

const CONTEXT_ID_SCHEMA = z.string().min(1).describe(
  'Omit contextId. The BitSentry MCP shim injects the scoped context handle automatically.',
)
const catalogs = new Map<string, HostToolCatalog>()

/** Lists the tools that a session may call, compiled once for each kind of session. */
export function hostToolCatalogFor({ toolProfile = 'incident', mcpGateway }: HostToolContext): HostToolCatalog {
  const signature = `${toolProfile}:${mcpGateway === undefined ? 'host' : 'host+mcp'}`
  let catalog = catalogs.get(signature)
  if (catalog === undefined) {
    const specs = [
      ...(toolProfile === 'runbook_step' ? [] : getHostTools()),
      ...(mcpGateway === undefined ? [] : buildMcpGatewayHostTools(mcpGateway)),
    ]
    const tools = specs.map(({ name, description, argsSchema, providerArgsSchema: schema = argsSchema }) =>
      ({ name, description, schema, schemaWithContextId: schema.extend({ contextId: CONTEXT_ID_SCHEMA.optional() }) }))
    catalog = { signature, tools: new Map(tools.map((tool) => [tool.name, tool])) }
    catalogs.set(signature, catalog)
  }
  return catalog
}

function formatHostToolText(rawText: string, contextId: string | undefined): string {
  if (contextId === undefined) return rawText
  try {
    const payload: unknown = JSON.parse(rawText)
    if (isRecord(payload)) {
      return JSON.stringify({ contextId, ...payload }, null, 2)
    }
  } catch {
    // Tool output that is not a JSON object cannot carry a structured handle.
  }
  return rawText
}

/** Runs one host tool after checking its context handle, and fences what it returns as untrusted. */
export async function callHostTool(
  context: HostToolContext,
  contextId: string | undefined,
  name: string,
  args: unknown,
): Promise<HostToolCallResult> {
  let toolArgs = args
  if (isJsonInputObject(args) && Object.hasOwn(args, 'contextId')) {
    const { contextId: suppliedContextId, ...rest } = args
    if (contextId !== undefined && suppliedContextId !== undefined && suppliedContextId !== contextId) {
      const message = 'The contextId is not authorised for this host-tool session. Omit contextId so the BitSentry MCP shim can inject the scoped handle.'
      return { content: [{ type: 'text', text: JSON.stringify({ code: 'INVALID_CONTEXT_HANDLE', message }) }], isError: true }
    }
    toolArgs = rest
  }
  const result = await executeHostTool(context, name, toolArgs)
  const rawText = result?.error ?? result?.output ?? 'Host tool completed without output.'
  const text = formatHostToolText(rawText, contextId)
  return {
    content: [{ type: 'text', text: wrapUntrustedPromptData(text) }],
    ...(result?.error !== undefined ? { isError: true } : {}),
  }
}
