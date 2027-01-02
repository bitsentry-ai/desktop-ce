import { createHash } from "node:crypto";
import type { JsonObject } from "../../shared/json";
import { MCP_GATEWAY_TOOL_NAMES, describeMcpToolSchema, invokeMcpToolSchema, listMcpServersToolSchema, mcpGatewayToolNameSchema, searchMcpToolsToolSchema, type ExternalMcpGatewayPort, type InvokeMcpToolInput, type McpGatewayToolName, type McpInvokeToolContext, type McpInvokeToolResult, type McpToolFailure } from "../mcp";
import type { RunbookGateway } from "../runbooks/runbook.gateway";
import type { ToolResult } from "./types";
import { getHostTools, type HostToolContext, type HostToolSpec } from "./host-tools";

/** Ordered list of the 4 external MCP gateway meta-tool names. */
export const MCP_GATEWAY_HOST_TOOL_NAMES: readonly McpGatewayToolName[] = [MCP_GATEWAY_TOOL_NAMES.listServers, MCP_GATEWAY_TOOL_NAMES.searchTools, MCP_GATEWAY_TOOL_NAMES.describeTool, MCP_GATEWAY_TOOL_NAMES.invokeTool];
const MCP_GATEWAY_HOST_TOOL_NAME_SET: ReadonlySet<string> = new Set(MCP_GATEWAY_HOST_TOOL_NAMES);
const gatewayToolsCache = new WeakMap<ExternalMcpGatewayPort, readonly HostToolSpec<unknown>[]>();
let nextMcpInvocationSequence = 0;

const rejectRunbookAccess = (): Promise<never> => Promise.reject(new Error("Runbook tools are unavailable in this external MCP tool context."));

/** Fail-closed RunbookGateway used when only external MCP gateway tools are active. */
export const UNAVAILABLE_RUNBOOK_GATEWAY: RunbookGateway = {
  listExecutable: rejectRunbookAccess, getRunbookContext: rejectRunbookAccess, start: rejectRunbookAccess, get: rejectRunbookAccess,
  getLatestForIncidentThread: rejectRunbookAccess, waitForCompletion: rejectRunbookAccess, subscribe: () => () => undefined, cancel: rejectRunbookAccess,
};

/** Returns whether a tool name is one of the 4 external MCP gateway meta-tools. */
export function isMcpGatewayToolName(name: string): name is McpGatewayToolName {
  return MCP_GATEWAY_HOST_TOOL_NAME_SET.has(name);
}

function formatMcpInvokeResult(result: McpInvokeToolResult): ToolResult {
  if (!result.ok) return { error: JSON.stringify(result) };
  if (result.isError === true) return { error: result.output.trim() || "External MCP tool returned an error." };
  if (result.structuredContent === undefined && result.truncated !== true) return { output: result.output };
  const payload: JsonObject = {
    output: result.output,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    ...(result.truncated === true ? { truncated: true } : {}),
  };
  return { output: JSON.stringify(payload) };
}

function hashArguments(args: JsonObject): string {
  return createHash("sha256").update(JSON.stringify(args)).digest("hex");
}

function handleApprovalRequired(
  mcpGateway: ExternalMcpGatewayPort,
  context: HostToolContext,
  args: InvokeMcpToolInput,
  invokeContext: McpInvokeToolContext,
  invocationId: string,
  failure: McpToolFailure,
): ToolResult {
  const requestMcpApproval = context.requestMcpApproval;
  if (requestMcpApproval === undefined) return { error: JSON.stringify(failure) };
  const toolProfile = invokeContext.toolProfile ?? "incident";
  const requestKey = `${context.session.id}:${context.session.currentTurnId ?? "turn"}:${args.serverName}:${args.toolName}:${invocationId}`;
  const { serverId, configRevision, riskLevel, remediation } = failure;
  const argumentsSha256 = hashArguments(args.arguments);
  const payload = { serverId, configRevision, serverName: args.serverName, toolName: args.toolName, arguments: args.arguments, argumentsSha256, toolProfile, riskLevel, reason: failure.message, remediation };
  const { approvalId } = requestMcpApproval(requestKey, payload, async () => {
    if (hashArguments(args.arguments) !== argumentsSha256) throw new Error("The arguments changed after this call was approved. Nothing ran.");
    return formatMcpInvokeResult(await mcpGateway.invokeTool(args, { ...invokeContext, approved: true, expectedServerId: serverId, expectedRevision: configRevision }));
  });
  return {
    output: JSON.stringify({
      status: "waiting_for_approval",
      approvalId,
      serverName: args.serverName,
      toolName: args.toolName,
      riskLevel,
      arguments: args.arguments,
      toolProfile,
      message: "Nothing has run yet. Safe Tools mode needs the engineer to approve this external MCP tool call in the chat. Tell them and end your turn. Do not call invoke_mcp_tool again for it.",
    }),
  };
}

/** Builds and caches the 4 external MCP gateway meta-tools bound to an {@link ExternalMcpGatewayPort}. */
export function buildMcpGatewayHostTools(mcpGateway: ExternalMcpGatewayPort): readonly HostToolSpec<unknown>[] {
  const cached = gatewayToolsCache.get(mcpGateway);
  if (cached !== undefined) return cached;
  const tools: readonly HostToolSpec<unknown>[] = [
    {
      name: MCP_GATEWAY_TOOL_NAMES.listServers,
      description: "List user-configured external MCP servers and their status. Secrets and environment variable values are never returned.",
      argsSchema: listMcpServersToolSchema,
      handler: async (_ctx: HostToolContext, rawArgs: unknown) => {
        const servers = (await mcpGateway.listServers(listMcpServersToolSchema.parse(rawArgs))).map((s) => ({
          id: s.id,
          name: s.name,
          transportType: s.transportType,
          enabled: s.enabled,
          status: s.status,
          signIn: s.signIn,
          toolCount: s.toolCount,
          ...(s.lastError !== undefined ? { lastError: s.lastError } : {}),
          ...(s.unavailableReason !== undefined ? { unavailableReason: s.unavailableReason } : {}),
        }));
        return { output: JSON.stringify({ servers }) };
      },
    },
    {
      name: MCP_GATEWAY_TOOL_NAMES.searchTools,
      description: "Search tools across enabled external MCP servers by keyword, server name, or read-only filter within a byte budget. Compacted schemas are included by default.",
      argsSchema: searchMcpToolsToolSchema,
      handler: async (context: HostToolContext, rawArgs: unknown) => {
        const result = await mcpGateway.searchTools(searchMcpToolsToolSchema.parse(rawArgs), {
          accessLevel: context.session.accessLevel ?? "auto-accept-edits",
          toolProfile: context.toolProfile ?? "incident",
        });
        return { output: JSON.stringify(result) };
      },
    },
    {
      name: MCP_GATEWAY_TOOL_NAMES.describeTool,
      description: "Inspect the full input schema, risk level, and policy mode of one external MCP tool before invoking it.",
      argsSchema: describeMcpToolSchema,
      handler: async (context: HostToolContext, rawArgs: unknown) => {
        const result = await mcpGateway.describeTool(describeMcpToolSchema.parse(rawArgs), {
          accessLevel: context.session.accessLevel ?? "auto-accept-edits",
          toolProfile: context.toolProfile ?? "incident",
        });
        return result.ok ? { output: JSON.stringify(result.tool) } : { error: JSON.stringify(result) };
      },
    },
    {
      name: MCP_GATEWAY_TOOL_NAMES.invokeTool,
      description: "Invoke one external MCP tool through BitSentry's policy gateway. Write or unclassified calls may require engineer approval in Safe Tools mode.",
      argsSchema: invokeMcpToolSchema,
      handler: async (context: HostToolContext, rawArgs: unknown) => {
        const args = invokeMcpToolSchema.parse(rawArgs);
        const invocationId = `mcp-call-${String(++nextMcpInvocationSequence)}`;
        const invokeContext: McpInvokeToolContext = { signal: context.signal, sessionId: context.session.id, toolCallId: invocationId, accessLevel: context.session.accessLevel ?? "auto-accept-edits", toolProfile: context.toolProfile ?? "incident" };
        const result = await mcpGateway.invokeTool(args, invokeContext);
        if (!result.ok && result.code === "approval_required") {
          return handleApprovalRequired(mcpGateway, context, args, invokeContext, invocationId, result);
        }
        return formatMcpInvokeResult(result);
      },
    },
  ];
  gatewayToolsCache.set(mcpGateway, tools);
  return tools;
}

/** Looks up one gateway meta-tool spec by name for the provided gateway port. */
export function getMcpGatewayHostTool(mcpGateway: ExternalMcpGatewayPort, name: string): HostToolSpec<unknown> | undefined {
  return mcpGatewayToolNameSchema.safeParse(name).success ? buildMcpGatewayHostTools(mcpGateway).find((tool) => tool.name === name) : undefined;
}

/** Returns the effective host tool names for a context's active profile and MCP gateway attachment. */
export function getEffectiveHostToolNames(context?: Pick<HostToolContext, "mcpGateway" | "toolProfile">): readonly string[] {
  const hasMcpGateway = context?.mcpGateway !== undefined;
  if ((context?.toolProfile ?? "incident") === "runbook_step") return hasMcpGateway ? MCP_GATEWAY_HOST_TOOL_NAMES : [];
  const builtinNames = getHostTools().map((tool) => tool.name);
  return hasMcpGateway ? [...builtinNames, ...MCP_GATEWAY_HOST_TOOL_NAMES] : builtinNames;
}

/** Returns whether a tool name is allowed for the context's active profile and MCP gateway attachment. */
export function isEffectiveHostToolName(name: string, context?: Pick<HostToolContext, "mcpGateway" | "toolProfile">): boolean {
  return getEffectiveHostToolNames(context).includes(name);
}
