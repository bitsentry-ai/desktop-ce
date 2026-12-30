import { z } from "zod";

const ENV_NAME = "[A-Za-z_][A-Za-z0-9_]*";
const ENV_REF_RE = new RegExp(String.raw`\$\{(?:env:)?(${ENV_NAME})(?::-([^}]*))?\}`, "g");
const PLAIN_REF_RE = new RegExp(String.raw`^\$\{(?:env:)?${ENV_NAME}\}$`);
const FALLBACK_REF_RE = new RegExp(String.raw`\$\{(?:env:)?${ENV_NAME}:-[^}]*\}`);
const SECRET_NAME_PARTS = ["apikey", "accesskey", "privatekey", "secret", "token", "password", "passwd", "bearer", "cookie", "credential", "webhook"];
const SECRET_NAME_WORDS = new Set(["key", "keys", "pat", "auth", "authorization", "private", "session", "cert", "sig", "signature", "jwt", "dsn"]);
const SECRET_VALUE_RES = [
  /^(?:bearer|basic|token|api[-_ ]?key|digest|aws4-hmac-sha256)(?:\s|\s*[:=]\s*\S)/i,
  /^(?:sk-|gh[pousr]_|github_pat_|xox[abprs]-|akia|aiza)/i,
  /\b(?:bearer|basic)\s+\S{4,}/i,
  /\b(?:sk-[\w-]{8,}|gh[pousr]_[a-z0-9]{12,}|github_pat_\w{12,})/i,
  /\b(?:xox[abprs]-[a-z0-9-]{8,}|aiza[\w-]{16,}|akia[0-9a-z]{16}|eyj[\w-]+\.[\w-]+\.)/i,
];
const mcpAccessLevelSchema = z.enum(["auto-accept-edits", "full-access"]);
export type McpAccessLevel = z.infer<typeof mcpAccessLevelSchema>;
const mcpFailureCodeSchema = z.enum(["invalid_arguments", "tool_not_found", "server_disabled", "server_unreachable", "policy_denied", "approval_required", "auth_required", "timeout", "response_too_large", "redirect_blocked", "protocol_error", "execution_failed", "circuit_open"]);
export type McpFailureCode = z.infer<typeof mcpFailureCodeSchema>;
export const MCP_ARGUMENT_NAMES_ERROR = "The argument names do not match the tool's schema. Nothing ran. Read the tool's schema, then call it again.";
const mcpExecutionCertaintySchema = z.enum(["not_run", "may_have_run"]);
export type McpExecutionCertainty = z.infer<typeof mcpExecutionCertaintySchema>;
export interface McpToolFailure { ok: false; code: McpFailureCode; certainty: McpExecutionCertainty; message: string; detail?: string; remediation?: string; riskLevel?: RiskLevel; serverId?: string; configRevision?: number; }
type RiskLevel = "read" | "write" | "unknown";
const riskLevelSchema = z.enum(["read", "write", "unknown"]);
type PolicyMode = "allow" | "approve" | "deny";
type PolicyRule = { defaultReadMode: PolicyMode; defaultWriteMode: PolicyMode; toolOverrides: Record<string, PolicyMode>; deniedTools: string[] };
type ToolAnnotations = { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
type DestinationResult = { ok: true; url: URL; origin: string; isLoopback: boolean } | { ok: false; reason: string };
function isLoopbackHost(raw: string): boolean {
  const host = raw.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "[::1]") return true;
  const parts = host.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p)) && Number.parseInt(parts[0], 10) === 127 && parts.every((p) => Number.parseInt(p, 10) <= 255);
}
/** Validates an MCP HTTP/SSE destination (HTTPS anywhere; plain HTTP on loopback only). */
export function parseCredentialDestination(urlText: string): DestinationResult {
  const trimmed = urlText.trim();
  if (!trimmed) return { ok: false, reason: "MCP URL must not be empty." };
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return { ok: false, reason: "MCP URL is malformed." }; }
  if (parsed.username || parsed.password) return { ok: false, reason: "MCP URL must not include embedded credentials." };
  const isLoopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback)) return { ok: true, url: parsed, origin: parsed.origin, isLoopback };
  return { ok: false, reason: parsed.protocol === "http:" ? "Plain HTTP MCP endpoints are permitted only on loopback hosts." : `Unsupported MCP URL protocol: ${parsed.protocol}` };
}
/** The one spelling of a server URL that decides whether two servers share a sign-in. */
export function normalizeMcpGrantUrl(rawUrl: string): string {
  let url: URL;
  try { url = new URL(rawUrl.trim()); } catch (error) { throw new Error("MCP server URL must be a valid HTTP or HTTPS URL.", { cause: error }); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("MCP server URL must use http:// or https://.");
  url.hash = "";
  while (url.pathname.length > 1 && url.pathname.endsWith("/")) url.pathname = url.pathname.slice(0, -1);
  return url.toString();
}
/** Returns true when a header or environment variable name indicates a secret credential. */
export function isSecretMcpHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_NAME_PARTS.some((part) => lower.includes(part)) || lower.split(/[^a-z0-9]+/).some((word) => SECRET_NAME_WORDS.has(word));
}
/** Returns true when a value holds a credential: a token by its shape, or a URL with a login, a secret query value or a secret fragment. */
export function looksLikeMcpSecret(value: string): boolean {
  const text = value.trim();
  if (SECRET_VALUE_RES.some((pattern) => pattern.test(text))) return true;
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return url.username.length > 0 || url.password.length > 0 || [...url.searchParams].some(isSecretUrlEntry) || hasSecretFragment(url);
}
export function isSecretUrlEntry([key, value]: [string, string]): boolean { return value.length > 0 && !isPlainEnvReference(value) && (isSecretMcpHeader(key) || looksLikeMcpSecret(value)); }
export function hasSecretFragment(url: URL): boolean {
  const fragment = url.hash.slice(1);
  return hasEnvFallbackReference(fragment) || [...new URLSearchParams(fragment)].some(isSecretUrlEntry) || looksLikeMcpSecret(fragment);
}
/** Classifies an MCP tool fail-closed as `write` unless overridden or trusted read-only. */
export function classifyMcpToolRisk(annotations: ToolAnnotations | undefined, trustReadOnlyHints: boolean, explicitOverride?: RiskLevel): RiskLevel { if (explicitOverride !== undefined) { return explicitOverride; } return annotations?.destructiveHint !== true && trustReadOnlyHints && annotations?.readOnlyHint === true ? "read" : "write"; }
/** Computes effective tool policy under the active access level (`deny` always wins). */
export function effectiveMcpToolPolicy(riskLevel: RiskLevel, toolName: string, policy: PolicyRule, accessLevel: McpAccessLevel): PolicyMode {
  if (policy.deniedTools.includes(toolName)) return "deny";
  const override = Object.hasOwn(policy.toolOverrides, toolName) ? policy.toolOverrides[toolName] : undefined;
  const base = override ?? (riskLevel === "read" ? policy.defaultReadMode : policy.defaultWriteMode);
  if (base === "deny") return "deny";
  return accessLevel === mcpAccessLevelSchema.enum["auto-accept-edits"] && riskLevel !== "read" ? "approve" : base;
}
/** Builds the canonical BitSentry tool identifier for an external MCP tool. */
export function canonicalMcpToolName(serverName: string, toolName: string): string { return `mcp__${serverName}__${toolName}`; }
/** Formats a structured MCP tool failure with a closed error code and execution certainty. */
export function formatMcpToolFailure(input: Omit<McpToolFailure, "ok">): McpToolFailure { return { ok: false, code: mcpFailureCodeSchema.parse(input.code), certainty: mcpExecutionCertaintySchema.parse(input.certainty), message: input.message, ...(input.detail !== undefined ? { detail: input.detail } : {}), ...(input.remediation !== undefined ? { remediation: input.remediation } : {}), ...(input.riskLevel !== undefined ? { riskLevel: riskLevelSchema.parse(input.riskLevel) } : {}), ...(input.serverId !== undefined ? { serverId: input.serverId } : {}), ...(input.configRevision !== undefined ? { configRevision: input.configRevision } : {}) }; }
/** Expands `${NAME}`, `${NAME:-default}`, and `${env:NAME}` placeholders in a single pass. */
export function expandMcpEnvironmentReferences(text: string, envMap: Readonly<Record<string, string | undefined>>) {
  const missing: string[] = []; const resolvedNames: string[] = []; const seen = new Set<string>();
  const value = text.replace(ENV_REF_RE, (match, name: string, fallback: string | undefined) => {
    const resolved = Object.hasOwn(envMap, name) ? envMap[name] : undefined;
    if (resolved) resolvedNames.push(name);
    if (fallback !== undefined) return resolved || fallback;
    if (resolved !== undefined) return resolved;
    if (!seen.has(name)) { seen.add(name); missing.push(name); }
    return match;
  });
  return { value, missing, resolvedNames };
}
export function isPlainEnvReference(value: string): boolean { return PLAIN_REF_RE.test(value.trim()); }
export function hasEnvFallbackReference(value: string): boolean { return FALLBACK_REF_RE.test(value); }
