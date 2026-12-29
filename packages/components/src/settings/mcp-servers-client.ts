import { parseCredentialDestination, parseMcpJsonImport, type McpImportDroppedField, type McpImportValueToEnter, type McpJsonImportResult, type McpServerConfig, type McpServerRecord, type McpServerStatus, type McpServerSummary, type McpToolDescriptor, type McpToolPolicyMode, type McpTransportType } from "@bitsentry-ce/core/features/mcp";

/** Result of probing a configured MCP server. */
export interface DesktopMcpProbeResult { status: "connected" | "unreachable" | "auth_required" | "error"; latencyMs?: number; toolCount: number; serverVersion?: string; error?: string }
/** Result of refreshing a server's discovered tool catalog. */
export interface DesktopMcpRefreshToolsResult { tools: McpToolDescriptor[]; toolCount: number; syncedAt: string }
/** Outcome returned after importing MCP server definitions from JSON. */
export interface DesktopMcpImportJsonOutcome { imported: McpServerRecord[]; valuesToEnter: McpImportValueToEnter[]; dropped: McpImportDroppedField[]; skipped: { name: string; reason: string }[] }
/** Read-only sanitized MCP server discovered from another local coding agent. */
export interface DiscoveredAgentMcpServer {
  fingerprint: string; name: string; transport: McpTransportType;
  command?: string; args?: string[]; cwd?: string; url?: string;
  env: Record<string, { value: string; sensitive: boolean }>;
  headers: Record<string, { value: string; sensitive: boolean }>;
  valuesToEnter: { kind: McpImportValueToEnter["target"]; key: string }[];
  dropped: string[];
  sources: { agent: "claude" | "codex" | "cursor" | "antigravity" | "kiro"; filePath: string; serverName: string }[];
}
/** How a server without a browser sign-in proves who is calling; `secret` is a new token, `null` to delete it, or missing to keep it. */
export interface McpServerAuthInput { mode: "none" | "bearer" | "headers" | "oauth2"; secret?: string | null }
export type McpAuthMode = McpServerAuthInput["mode"];
/** The configuration of a saved server, as the edit form reads it. */
export type McpServerDetails = McpServerConfig & { id: string; revision: number; authMode?: McpAuthMode; hasSecret?: boolean };
export type McpServerSaveInput = McpServerConfig & { auth?: McpServerAuthInput };
export type McpToolListItem = Pick<McpToolDescriptor, "canonicalName" | "toolName" | "description" | "riskLevel"> & { policyMode: string };
/** One row of the server list. A client that sends `details` and `tools` along needs no `get` or `listTools`. */
export interface McpServerListItem extends Pick<McpServerSummary, "id" | "name" | "enabled" | "transportType" | "signIn" | "icon" | "toolCount" | "targetSummary" | "unavailableReason" | "lastError"> {
  status: McpServerStatus | "degraded" | "unreachable";
  tools?: McpToolListItem[];
  details?: McpServerDetails;
  badges?: string[];
}
/** Client port behind the MCP settings section. A product leaves out the parts it does not offer. */
export interface McpServersClientPort<Item extends McpServerListItem = McpServerListItem> {
  list(): Promise<Item[]>;
  get?(id: string): Promise<McpServerDetails | null>;
  create(input: McpServerSaveInput): Promise<{ name: string }>;
  update(server: Item, data: Partial<Omit<McpServerSaveInput, "name">>, expectedRevision: number): Promise<{ name: string }>;
  delete(id: string): Promise<{ deleted: boolean }>;
  toggleEnabled(id: string, enabled: boolean): Promise<{ name: string }>;
  probe(id: string): Promise<DesktopMcpProbeResult>;
  refreshTools(id: string): Promise<{ toolCount: number }>;
  listTools?(id: string): Promise<McpToolListItem[]>;
  importJson(input: { rawJson: string; enableImported?: boolean }): Promise<Pick<DesktopMcpImportJsonOutcome, "skipped"> & { imported: readonly unknown[]; valuesToEnter: readonly { server: string; name: string }[] }>;
  discoverAgentServers?(): Promise<DiscoveredAgentMcpServer[]>;
  oauth?: {
    start(id: string): Promise<{ authorizationUrl: string; loopbackSupported: boolean }>;
    complete(id: string, callbackUrl: string): Promise<{ signedInAt: string }>;
    signOut(id: string): Promise<{ signedOut: boolean }>;
  };
}
/** What the server form and the JSON import accept in one product. */
export interface McpServerFormOptions {
  transports: readonly McpTransportType[];
  /** Offers these sign-in modes with one stored token, in place of the OAuth client registration. */
  authModes?: readonly McpAuthMode[];
  canChangeTransport: boolean;
  readModes: readonly McpToolPolicyMode[];
  writeModes: readonly McpToolPolicyMode[];
  maxTimeoutMs?: number;
  isValidUrl: (url: string) => boolean;
  parseJsonImport: (rawJson: string) => McpJsonImportResult;
}
export const DESKTOP_MCP_FORM_OPTIONS: McpServerFormOptions = {
  transports: ["stdio", "http", "sse"],
  canChangeTransport: false,
  readModes: ["allow", "approve", "deny"],
  writeModes: ["approve", "deny", "allow"],
  isValidUrl: (url) => parseCredentialDestination(url).ok,
  parseJsonImport: parseMcpJsonImport,
};
