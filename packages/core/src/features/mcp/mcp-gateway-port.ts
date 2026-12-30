import { z } from "zod";
import { jsonObjectSchema, type JsonObject } from "../../shared/json";
import { mcpServerNameSchema, type McpServerSummary, type McpToolDescriptor, type McpToolProfile, type McpToolRiskLevel } from "./mcp.schemas";
import type { McpSearchResult } from "./mcp-search-index";
import type { McpAccessLevel, McpToolFailure } from "./mcp-policy";

/** Exact tool names exposed by the MCP gateway meta-tool surface. */
export const MCP_GATEWAY_TOOL_NAMES = { listServers: "list_mcp_servers", searchTools: "search_mcp_tools", describeTool: "describe_mcp_tool", invokeTool: "invoke_mcp_tool" } as const;
export const mcpGatewayToolNameSchema = z.enum(["list_mcp_servers", "search_mcp_tools", "describe_mcp_tool", "invoke_mcp_tool"]); export type McpGatewayToolName = z.infer<typeof mcpGatewayToolNameSchema>;
export const listMcpServersToolSchema = z.object({ includeDisabled: z.boolean().optional() }).strict(); export type ListMcpServersInput = z.infer<typeof listMcpServersToolSchema>;
export const searchMcpToolsToolSchema = z.object({ query: z.string().max(500).default(""), serverName: z.string().min(1).max(48).optional(), readOnlyOnly: z.boolean().optional(), includeSchemas: z.boolean().optional(), maxBytes: z.number().int().min(256).max(65_536).optional(), limit: z.number().int().min(1).max(50).optional() }).strict(); export type SearchMcpToolsInput = z.infer<typeof searchMcpToolsToolSchema>;
export const describeMcpToolSchema = z.object({ serverName: mcpServerNameSchema, toolName: z.string().min(1).max(256) }).strict(); export type DescribeMcpToolInput = z.infer<typeof describeMcpToolSchema>;
export const invokeMcpToolSchema = z.object({ serverName: mcpServerNameSchema, toolName: z.string().min(1).max(256), arguments: jsonObjectSchema.default({}) }).strict(); export type InvokeMcpToolInput = z.infer<typeof invokeMcpToolSchema>;
export type McpDescribeToolResult = { ok: true; tool: McpToolDescriptor } | McpToolFailure;
export type McpInvokeToolResult = { ok: true; output: string; isError?: boolean; structuredContent?: JsonObject; truncated?: boolean } | McpToolFailure;
export interface McpToolApprovalRequestPayload { serverName: string; toolName: string; arguments: JsonObject; toolProfile: McpToolProfile; riskLevel?: McpToolRiskLevel; serverId?: string; configRevision?: number; argumentsSha256: string; reason: string; remediation?: string; }
export interface McpInvokeToolContext { signal?: AbortSignal; sessionId?: string; toolCallId?: string; accessLevel?: McpAccessLevel; toolProfile?: McpToolProfile; approved?: boolean; expectedServerId?: string; expectedRevision?: number; }
/** Compact prompt manifest returned by an MCP gateway so models can skip discovery roundtrips. */
export interface McpPromptManifest {
  servers: Array<{ name: string; toolCount: number }>;
  inlineTools: Array<Pick<McpToolDescriptor, "serverName" | "toolName" | "description" | "inputSchema" | "riskLevel">>;
}
/** Browser-safe port contract implemented by the main-process MCP gateway runtime. */
export interface ExternalMcpGatewayPort {
  hasEnabledServers(): Promise<boolean>;
  getPromptManifest(options?: { accessLevel?: McpAccessLevel; toolProfile?: McpToolProfile }): Promise<McpPromptManifest>;
  listServers(input?: ListMcpServersInput): Promise<McpServerSummary[]>;
  searchTools(input: SearchMcpToolsInput, options?: { accessLevel?: McpAccessLevel; toolProfile?: McpToolProfile }): Promise<McpSearchResult>;
  describeTool(input: DescribeMcpToolInput, options?: { accessLevel?: McpAccessLevel; toolProfile?: McpToolProfile }): Promise<McpDescribeToolResult>;
  invokeTool(input: InvokeMcpToolInput, context?: McpInvokeToolContext): Promise<McpInvokeToolResult>;
}
