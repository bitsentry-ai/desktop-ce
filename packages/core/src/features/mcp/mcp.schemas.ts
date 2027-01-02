import { z } from "zod";
import { isJsonObject, jsonObjectSchema, type JsonObject, type JsonValue } from "../../shared/json";
import { isRecord } from "../../shared/values";
import { hasEnvFallbackReference, hasSecretFragment, isPlainEnvReference, isSecretMcpHeader, isSecretUrlEntry, looksLikeMcpSecret } from "./mcp-policy";

const RESERVED_NAMES = new Set(["bitsentry", "t3-code", "t3-code-direct"]);
const ASSIGNMENT_RE = /^([A-Za-z_][\w.-]*)=([\s\S]*)$/;
const STDIO_KEYS = new Set(["type", "transport", "command", "args", "env", "cwd"]);
const HTTP_KEYS = new Set(["type", "transport", "transportType", "url", "serverUrl", "httpUrl", "endpointUrl", "headers", "oauth", "authType"]);
const HTTP_TYPES = new Set(["http", "streamable-http", "streamable_http", "streamablehttp", "remote", "sse"]);
const OAUTH_KEYS = new Set(["clientId", "issuer", "authorizationEndpoint", "tokenEndpoint", "scopes", "clientSecret"]);
/** Validated MCP server identifier excluding BitSentry-reserved names. */
export const mcpServerNameSchema = z.string().trim().min(1).max(48).regex(/^[a-z][a-z0-9_-]*$/, { message: "Server name must start with a lowercase letter and use only lowercase letters, digits, hyphens, or underscores." }).refine((n) => !RESERVED_NAMES.has(n), { message: "Server name is reserved." });
export const mcpTransportTypeSchema = z.enum(["stdio", "http", "sse"]); export type McpTransportType = z.infer<typeof mcpTransportTypeSchema>;
export const mcpToolRiskLevelSchema = z.enum(["read", "write", "unknown"]); export type McpToolRiskLevel = z.infer<typeof mcpToolRiskLevelSchema>;
const mcpToolPolicyModeSchema = z.enum(["allow", "approve", "deny"]); export type McpToolPolicyMode = z.infer<typeof mcpToolPolicyModeSchema>;
export const mcpServerSignInStateSchema = z.enum(["signed-in", "signed-out", "no-sign-in", "unreachable"]); export type McpServerSignInState = z.infer<typeof mcpServerSignInStateSchema>;
const mcpServerStatusSchema = z.enum(["idle", "connected", "disconnected", "error", "disabled", "auth_required"]); export type McpServerStatus = z.infer<typeof mcpServerStatusSchema>;
export const mcpToolProfileSchema = z.enum(["incident", "runbook_step"]); export type McpToolProfile = z.infer<typeof mcpToolProfileSchema>;
const variableSchema = z.object({ name: z.string().trim().min(1), value: z.string(), sensitive: z.boolean(), valueRedacted: z.boolean().optional(), storedAs: z.object({ server: z.string().min(1), variable: z.string().min(1) }).strict().optional() }).strict(); export type McpServerVariable = z.infer<typeof variableSchema>;
const oauthSchema = z.object({ clientId: z.string().trim().min(1), issuer: z.url().optional(), authorizationEndpoint: z.url().optional(), tokenEndpoint: z.url().optional(), scopes: z.array(z.string().min(1)).optional(), clientSecret: z.object({ value: z.string(), sensitive: z.boolean(), valueRedacted: z.boolean().optional(), storedAs: z.object({ server: z.string().min(1) }).strict().optional() }).strict().optional() }).strict(); export type McpServerOAuth = z.infer<typeof oauthSchema>;
const httpShape = { url: z.string().trim().min(1), headers: z.array(variableSchema), oauth: oauthSchema.optional() };
const transportSchema = z.discriminatedUnion("type", [z.object({ type: z.literal("stdio"), command: z.string().trim().min(1), args: z.array(z.string()), env: z.array(variableSchema), cwd: z.string().min(1).optional() }).strict(), z.object({ type: z.literal("http"), ...httpShape }).strict(), z.object({ type: z.literal("sse"), ...httpShape }).strict()]); export type McpServerTransportConfig = z.infer<typeof transportSchema>;
const mcpToolPolicyRuleSchema = z.object({ defaultReadMode: mcpToolPolicyModeSchema, defaultWriteMode: mcpToolPolicyModeSchema, toolOverrides: z.record(z.string().min(1), mcpToolPolicyModeSchema), deniedTools: z.array(z.string().min(1)) }).strict(); export type McpToolPolicyRule = z.infer<typeof mcpToolPolicyRuleSchema>;
export const DEFAULT_MCP_TOOL_POLICY: McpToolPolicyRule = { defaultReadMode: "allow", defaultWriteMode: "approve", toolOverrides: {}, deniedTools: [] };
/** Reads a stored policy: an empty object means the default policy, and anything unreadable denies every tool. */
export function parseMcpToolPolicyRule(rawJson: string): McpToolPolicyRule {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { parsed = undefined; }
  if (isRecord(parsed) && Object.keys(parsed).length === 0) return DEFAULT_MCP_TOOL_POLICY;
  return mcpToolPolicyRuleSchema.safeParse(parsed).data ?? { ...DEFAULT_MCP_TOOL_POLICY, defaultReadMode: "deny", defaultWriteMode: "deny" };
}
const settingsShape = { enabled: z.boolean(), eager: z.boolean(), transport: transportSchema, toolPolicy: mcpToolPolicyRuleSchema, trustReadOnlyHints: z.boolean(), timeoutMs: z.number().int().min(1000).max(300_000) };
export const mcpServerConfigSchema = z.object({ name: mcpServerNameSchema, ...settingsShape, enabled: settingsShape.enabled.default(true), eager: settingsShape.eager.default(false), toolPolicy: mcpToolPolicyRuleSchema.default(DEFAULT_MCP_TOOL_POLICY), trustReadOnlyHints: settingsShape.trustReadOnlyHints.default(false), timeoutMs: settingsShape.timeoutMs.default(30_000) }).strict(); export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;
/** Changes to a saved server; a setting that is left out keeps its value. */
export const mcpServerUpdateSchema = z.object(settingsShape).partial().strict(); export type McpServerUpdate = z.infer<typeof mcpServerUpdateSchema>;
export const mcpServerRecordSchema = mcpServerConfigSchema.extend({ id: z.string().min(1), revision: z.number().int().min(0), lastStatus: mcpServerStatusSchema, lastError: z.string().nullable(), lastToolCount: z.number().int().min(0), lastSyncedAt: z.string().nullable(), createdAt: z.string().min(1), updatedAt: z.string().min(1) }).strict(); export type McpServerRecord = z.infer<typeof mcpServerRecordSchema>;
export const mcpToolAnnotationsSchema = z.object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional(), idempotentHint: z.boolean().optional(), openWorldHint: z.boolean().optional() }); export type McpToolAnnotations = z.infer<typeof mcpToolAnnotationsSchema>;
/** Result of the MCP `tools/list` method. */
export const mcpToolsListResultSchema = z.object({ tools: z.array(z.object({ name: z.string().min(1), title: z.string().optional(), description: z.string().optional(), inputSchema: jsonObjectSchema.optional(), outputSchema: jsonObjectSchema.optional(), annotations: jsonObjectSchema.optional() })), nextCursor: z.string().optional() });
/** Result of the MCP `tools/call` method. */
export const mcpToolCallResultSchema = z.object({ content: z.array(z.unknown()).default([]), isError: z.boolean().optional(), structuredContent: jsonObjectSchema.optional() });
export interface McpToolDescriptor {
  serverId: string;
  serverName: string;
  toolName: string;
  canonicalName: string;
  title?: string;
  description: string;
  inputSchema: z.infer<typeof jsonObjectSchema>;
  annotations?: McpToolAnnotations;
  riskLevel: McpToolRiskLevel;
  policyMode: McpToolPolicyMode;
  utf8SchemaBytes: number;
}
export interface McpServerSummary {
  id: string;
  name: string;
  enabled: boolean;
  eager: boolean;
  transportType: McpTransportType;
  targetSummary: string;
  signIn: McpServerSignInState;
  status: McpServerStatus;
  icon?: string;
  toolCount: number;
  unavailableReason?: string;
  lastError?: string | null;
  lastSyncedAt?: string | null;
}
export interface McpImportValueToEnter { server: string; target: "env" | "header" | "bearer_token" | "oauth_client_secret" | "arg" | "url_param"; name: string; reason: "literal_secret" | "env_fallback"; }
export interface McpImportDroppedField { server: string; key: string; reason: string; }
/** Parsed result returned by {@link parseMcpJsonImport}. */
export interface McpJsonImportResult { servers: McpImportedServer[]; valuesToEnter: McpImportValueToEnter[]; dropped: McpImportDroppedField[]; rejected: McpImportRejectedServer[]; }
/** A server read from JSON, with the sign-in its entry asked for. */
export type McpImportedServer = McpServerConfig & { authType?: "bearer" | "oauth2" };
interface McpImportRejectedServer { name: string; reason: string; }
/** What {@link parseMcpJsonImport} accepts; by default every transport and any number of servers. */
export interface McpJsonImportOptions { allowStdio?: boolean; allowHttp?: boolean; maxServers?: number; }
const isSecretArgFlag = (flag: string) => flag === "-k" || flag === "-H" || /(?:^|[-_])header(?:[-_]|$)/i.test(flag) || isSecretMcpHeader(flag);
/** Removes credentials from a URL of any scheme: userinfo, secret query values and a secret fragment. */
export function sanitizeMcpUrl(server: string, rawUrl: string, valuesToEnter: McpImportValueToEnter[]): string {
  if (!URL.canParse(rawUrl)) return rawUrl;
  const u = new URL(rawUrl); const found: McpImportValueToEnter[] = [];
  const strip = (name: string, reason: McpImportValueToEnter["reason"] = "literal_secret") => { found.push({ server, target: "url_param", name, reason }); };
  if (u.username || u.password) { u.username = ""; u.password = ""; strip("userinfo"); }
  for (const [k, v] of [...u.searchParams]) {
    const reason = hasEnvFallbackReference(v) ? "env_fallback" : "literal_secret";
    if (reason === "literal_secret" && !isSecretUrlEntry([k, v])) continue;
    u.searchParams.set(k, ""); strip(k, reason);
  }
  if (hasSecretFragment(u)) { u.hash = ""; strip("fragment"); }
  valuesToEnter.push(...found);
  return found.length > 0 ? u.toString() : rawUrl;
}
/** Turns a free-form name into a server-name slug; validate the result with {@link mcpServerNameSchema}. */
export function slugifyMcpServerName(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-"); let a = 0; let b = s.length;
  while (a < b && (s[a] === "-" || s[a] === "_")) a += 1;
  while (b > a && (s[b - 1] === "-" || s[b - 1] === "_")) b -= 1;
  return s.slice(a, b);
}
function dropUnknown(server: string, obj: JsonObject, allowed: ReadonlySet<string>, dropped: McpImportDroppedField[], prefix = ""): void { for (const k of Object.keys(obj)) if (!allowed.has(k)) dropped.push({ server, key: `${prefix}${k}`, reason: "Unsupported field." }); }
function sanitizeVar(server: string, target: "env" | "header", name: string, val: string, valuesToEnter: McpImportValueToEnter[]): McpServerVariable {
  const sensitive = isSecretMcpHeader(name);
  if (hasEnvFallbackReference(val)) { valuesToEnter.push({ server, target, name, reason: "env_fallback" }); return { name, value: "", sensitive: true }; }
  if (isPlainEnvReference(val)) return { name, value: val.trim(), sensitive };
  if (sensitive || looksLikeMcpSecret(val)) { valuesToEnter.push({ server, target, name, reason: "literal_secret" }); return { name, value: "", sensitive: true }; }
  return { name, value: val, sensitive: false };
}
/** Reads an env or header map; secret values come back empty and marked sensitive. */
export function sanitizeMcpVariables(server: string, target: "env" | "header", raw: unknown, valuesToEnter: McpImportValueToEnter[], dropped: McpImportDroppedField[]): McpServerVariable[] {
  const label = target === "env" ? "env" : "headers";
  if (raw === undefined) return [];
  if (!isRecord(raw)) { dropped.push({ server, key: label, reason: "Expected an object mapping names to string values." }); return []; }
  const out: McpServerVariable[] = [];
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") { dropped.push({ server, key: `${label}.${k}`, reason: "Non-string variable value was ignored." }); continue; }
    out.push(sanitizeVar(server, target, k.trim(), v, valuesToEnter));
  }
  return out;
}
function parseOAuthSecret(server: string, raw: JsonValue | undefined, valuesToEnter: McpImportValueToEnter[]): McpServerOAuth["clientSecret"] {
  if (typeof raw !== "string") return undefined;
  if (isPlainEnvReference(raw)) return { value: raw.trim(), sensitive: true };
  valuesToEnter.push({ server, target: "oauth_client_secret", name: "clientSecret", reason: hasEnvFallbackReference(raw) ? "env_fallback" : "literal_secret" });
  return { value: "", sensitive: true };
}
function parseOAuth(server: string, raw: JsonValue | undefined, valuesToEnter: McpImportValueToEnter[], dropped: McpImportDroppedField[]): McpServerOAuth | undefined {
  if (raw === undefined) return undefined;
  if (!isJsonObject(raw) || typeof raw.clientId !== "string" || !raw.clientId.trim()) { dropped.push({ server, key: "oauth", reason: "OAuth config must be an object with a non-empty clientId." }); return undefined; }
  dropUnknown(server, raw, OAUTH_KEYS, dropped, "oauth.");
  const clientSecret = parseOAuthSecret(server, raw.clientSecret, valuesToEnter);
  const scopes = Array.isArray(raw.scopes) && raw.scopes.every((s) => typeof s === "string") ? raw.scopes : undefined;
  const parsed = oauthSchema.safeParse({ clientId: raw.clientId.trim(), ...(typeof raw.issuer === "string" ? { issuer: raw.issuer } : {}), ...(typeof raw.authorizationEndpoint === "string" ? { authorizationEndpoint: raw.authorizationEndpoint } : {}), ...(typeof raw.tokenEndpoint === "string" ? { tokenEndpoint: raw.tokenEndpoint } : {}), ...(scopes ? { scopes } : {}), ...(clientSecret ? { clientSecret } : {}) });
  if (!parsed.success) { dropped.push({ server, key: "oauth", reason: "OAuth config failed schema validation." }); return undefined; }
  return parsed.data;
}
function sanitizeArgValue(server: string, name: string, val: string, secretName: boolean, valuesToEnter: McpImportValueToEnter[]): string {
  if (!val || isPlainEnvReference(val)) return val;
  const [, key, assigned] = (secretName ? null : ASSIGNMENT_RE.exec(val)) ?? [];
  if (key && !looksLikeMcpSecret(key)) return `${key}=${sanitizeArgValue(server, key, assigned, isSecretArgFlag(key), valuesToEnter)}`;
  if (hasEnvFallbackReference(val)) { valuesToEnter.push({ server, target: "arg", name, reason: "env_fallback" }); return ""; }
  const cleanedUrl = sanitizeMcpUrl(server, val, valuesToEnter);
  if (cleanedUrl !== val) return cleanedUrl;
  if (secretName || looksLikeMcpSecret(val)) { valuesToEnter.push({ server, target: "arg", name, reason: "literal_secret" }); return ""; }
  return val;
}
function shouldStripNextArg(flag: string, next: string | undefined): next is string {
  if (!flag.startsWith("-") || next === undefined) return false;
  return (isSecretArgFlag(flag) && !next.startsWith("-")) || looksLikeMcpSecret(next) || hasEnvFallbackReference(next);
}
/** Reads a command-line argument list; values of secret flags, secret `KEY=VALUE` pairs and secret literals come back empty. */
export function sanitizeMcpArgs(server: string, raw: unknown, valuesToEnter: McpImportValueToEnter[], dropped: McpImportDroppedField[]): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) { dropped.push({ server, key: "args", reason: "Expected args to be an array of strings." }); return []; }
  const rawArgs: string[] = [];
  for (const a of raw) { if (typeof a === "string") { rawArgs.push(a); } else { dropped.push({ server, key: "args", reason: "Non-string arg was ignored." }); } }
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i]; const eqIdx = arg.startsWith("-") ? arg.indexOf("=") : -1;
    if (eqIdx > 0) { const flag = arg.slice(0, eqIdx); out.push(`${flag}=${sanitizeArgValue(server, flag, arg.slice(eqIdx + 1), isSecretArgFlag(flag), valuesToEnter)}`); continue; }
    const next = i + 1 < rawArgs.length ? rawArgs[i + 1] : undefined;
    if (shouldStripNextArg(arg, next)) { out.push(arg, sanitizeArgValue(server, arg, next, isSecretArgFlag(arg), valuesToEnter)); i += 1; continue; }
    out.push(sanitizeArgValue(server, `arg[${String(i)}]`, arg, false, valuesToEnter));
  }
  return out;
}
type ParsedEntry = Pick<McpImportedServer, "transport" | "authType">;
interface ImportState { options: McpJsonImportOptions; valuesToEnter: McpImportValueToEnter[]; dropped: McpImportDroppedField[] }
const textField = (entry: JsonObject, keys: readonly string[]): string | undefined => keys.map((k) => entry[k]).find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
function parseStdioEntry(server: string, entry: JsonObject, { options, valuesToEnter, dropped }: ImportState): ParsedEntry | string {
  if (options.allowStdio === false) return "Local stdio servers are not supported here. Use a remote HTTP or SSE server.";
  const command = textField(entry, ["command"]);
  if (command === undefined) return "Missing stdio command.";
  dropUnknown(server, entry, STDIO_KEYS, dropped);
  const cwd = typeof entry.cwd === "string" && entry.cwd.length > 0 ? entry.cwd : undefined;
  if (entry.cwd !== undefined && cwd === undefined) dropped.push({ server, key: "cwd", reason: "Expected cwd to be a non-empty string." });
  return { transport: { type: "stdio", command, args: sanitizeMcpArgs(server, entry.args, valuesToEnter, dropped), env: sanitizeMcpVariables(server, "env", entry.env, valuesToEnter, dropped), ...(cwd ? { cwd } : {}) } };
}
function parseAuthType(server: string, entry: JsonObject, valuesToEnter: McpImportValueToEnter[]): McpImportedServer["authType"] {
  const tokens = Object.keys(entry).filter((k) => !HTTP_KEYS.has(k) && !/type$|mode$|method$|url$/i.test(k) && isSecretMcpHeader(k) && textField(entry, [k]) !== undefined);
  valuesToEnter.push(...tokens.map((name) => ({ server, target: "bearer_token" as const, name, reason: "literal_secret" as const })));
  if (tokens.length > 0 || entry.authType === "bearer") return "bearer";
  return entry.authType === "oauth2" ? "oauth2" : undefined;
}
function parseRemoteEntry(server: string, entry: JsonObject, type: string, { options, valuesToEnter, dropped }: ImportState): ParsedEntry | string {
  if (!HTTP_TYPES.has(type)) return "Unsupported transport type. Use streamable HTTP or SSE.";
  const rawUrl = textField(entry, ["url", "serverUrl", "httpUrl", "endpointUrl"]);
  if (rawUrl === undefined) return "Missing HTTP/SSE server URL.";
  if (options.allowHttp === false && (!URL.canParse(rawUrl) || new URL(rawUrl).protocol !== "https:")) return "The server URL must be a valid https URL.";
  dropUnknown(server, entry, HTTP_KEYS, dropped);
  const authType = parseAuthType(server, entry, valuesToEnter);
  const oauth = parseOAuth(server, entry.oauth, valuesToEnter, dropped);
  return { transport: { type: type === "sse" ? "sse" : "http", url: sanitizeMcpUrl(server, rawUrl, valuesToEnter), headers: sanitizeMcpVariables(server, "header", entry.headers, valuesToEnter, dropped), ...(oauth ? { oauth } : {}) }, ...(authType ? { authType } : {}) };
}
function readServerMap(rawJson: string, dropped: McpImportDroppedField[]): JsonObject {
  let decoded: unknown;
  try { decoded = JSON.parse(rawJson); } catch (error) { throw new Error(`Invalid MCP JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  if (!isJsonObject(decoded)) throw new Error("MCP import JSON must be an object.");
  if (!Object.hasOwn(decoded, "mcpServers")) return decoded;
  dropUnknown("", decoded, new Set(["mcpServers"]), dropped);
  if (!isJsonObject(decoded.mcpServers)) throw new Error("Expected mcpServers to be a JSON object.");
  return decoded.mcpServers;
}
/** Parses Claude, Cursor, or Codex MCP JSON snippets, stripping literal secrets and fallback refs. */
export function parseMcpJsonImport(rawJson: string, options: McpJsonImportOptions = {}): McpJsonImportResult {
  const result: McpJsonImportResult = { servers: [], valuesToEnter: [], dropped: [], rejected: [] };
  const parseEntry = (rawName: string, entry: JsonValue): string | undefined => {
    if (!isJsonObject(entry)) return "Server entry must be a JSON object.";
    const name = mcpServerNameSchema.safeParse(slugifyMcpServerName(rawName)).data;
    if (name === undefined) return "Invalid or reserved MCP server name.";
    const type = textField(entry, ["type", "transport", "transportType"])?.toLowerCase() ?? "http";
    const state = { ...result, options };
    const parsed = type === "stdio" || typeof entry.command === "string" ? parseStdioEntry(name, entry, state) : parseRemoteEntry(name, entry, type, state);
    if (typeof parsed === "string") return parsed;
    result.servers.push({ name, enabled: true, eager: false, ...parsed, toolPolicy: { ...DEFAULT_MCP_TOOL_POLICY, toolOverrides: {}, deniedTools: [] }, trustReadOnlyHints: false, timeoutMs: 30_000 });
    return undefined;
  };
  const entries = Object.entries(readServerMap(rawJson, result.dropped));
  if (options.maxServers !== undefined && entries.length > options.maxServers) {
    return { ...result, rejected: [{ name: "(root)", reason: `Only ${String(options.maxServers)} servers can be imported at once. Nothing was imported.` }] };
  }
  for (const [name, entry] of entries) {
    const reason = parseEntry(name, entry);
    if (reason !== undefined) result.rejected.push({ name, reason });
  }
  return result;
}
