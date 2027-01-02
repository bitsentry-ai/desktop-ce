import type { z } from "zod";
import type { JsonObject, JsonValue } from "../../shared/json";
import { isRecord } from "../../shared/values";
import { compactToolJsonSchema } from "./compact-tool-json-schema";
import { McpHttpError } from "./mcp-http-session";
import { classifyMcpToolRisk } from "./mcp-policy";
import {
  mcpToolAnnotationsSchema,
  type McpToolAnnotations,
  type McpToolRiskLevel,
  type mcpToolCallResultSchema,
  type mcpToolsListResultSchema,
} from "./mcp.schemas";
import { utf8ByteLength } from "./utf8-byte-length";

const MAX_FENCED_DEPTH = 32;
const TITLE_MAX_CHARS = 256;
const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions"]);
const PLAIN_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

type Wrap = (text: string) => string;
type ToolsPage = z.infer<typeof mcpToolsListResultSchema>;

/** A tool as its server lists it. */
export type McpRemoteTool = ToolsPage["tools"][number];

/** The parts of a listed tool that every product shows, checks and searches. */
interface NormalizedMcpTool<Mode> {
  serverId: string;
  serverName: string;
  toolName: string;
  canonicalName: string;
  title?: string;
  description: string;
  inputSchema: JsonObject;
  annotations?: McpToolAnnotations;
  riskLevel: McpToolRiskLevel;
  policyMode: Mode;
  utf8SchemaBytes: number;
}

/**
 * Whether the top-level argument names can fit a tool's schema, so a call that cannot work never waits for an approval.
 * A schema this check cannot decide fits.
 */
export function mcpArgumentNamesFit(schema: JsonObject | undefined, args: JsonObject): boolean {
  const { $ref, properties, required, additionalProperties, patternProperties } = schema ?? {};
  if ($ref !== undefined || !isRecord(properties)) return true;
  const hasDefault = (name: string) => isRecord(properties[name]) && Object.hasOwn(properties[name], "default");
  const isMissing = (name: JsonValue) => typeof name === "string" && !Object.hasOwn(args, name) && !hasDefault(name);
  if (Array.isArray(required) && required.some(isMissing)) return false;
  const isClosed = additionalProperties === false && patternProperties === undefined;
  return !isClosed || Object.keys(args).every((name) => Object.hasOwn(properties, name));
}

/** Reads every page of `tools/list`. Two tools with one name are refused, because a policy could not tell them apart. */
export async function listAllMcpTools(
  readPage: (params: JsonObject) => Promise<ToolsPage>,
  limits: { maxPages: number; maxTools?: number },
): Promise<{ tools: McpRemoteTool[]; nextCursor?: string }> {
  const tools = new Map<string, McpRemoteTool>();
  const seen = new Set<string>();
  const maxTools = limits.maxTools ?? Number.POSITIVE_INFINITY;
  let cursor: string | undefined;
  do {
    if (cursor) seen.add(cursor);
    const page = await readPage(cursor ? { cursor } : {});
    for (const tool of page.tools) {
      if (tools.has(tool.name)) {
        throw new McpHttpError("protocol_error", "not_run", "MCP server listed two tools with the same name");
      }
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
  } while (cursor && !seen.has(cursor) && seen.size + 1 < limits.maxPages && tools.size < maxTools);
  return { tools: [...tools.values()].slice(0, maxTools), ...(cursor ? { nextCursor: cursor } : {}) };
}

/** Trims a text and cuts it to `maxChars`, with an ellipsis when something is missing. */
export function shortenMcpText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 3)}...`;
}

/** Turns listed tools into descriptors with a compact schema, a risk level and a policy. Their text is still untrusted. */
export function normalizeMcpToolDescriptors<Mode>(
  tools: readonly McpRemoteTool[],
  options: {
    serverId: string;
    serverName: string;
    trustReadOnlyHints: boolean;
    nameOf: (serverName: string, toolName: string) => string;
    policyOf: (toolName: string, riskLevel: McpToolRiskLevel) => Mode;
    maxDescriptionChars?: number;
    maxSchemaBytes?: number;
  },
): Array<NormalizedMcpTool<Mode>> {
  const { serverId, serverName, maxSchemaBytes = Number.POSITIVE_INFINITY, maxDescriptionChars = Number.POSITIVE_INFINITY } = options;
  return tools.flatMap((tool) => {
    const inputSchema = compactToolJsonSchema(tool.inputSchema ?? { type: "object" });
    const utf8SchemaBytes = utf8ByteLength(JSON.stringify(inputSchema));
    if (utf8SchemaBytes > maxSchemaBytes) return [];
    const annotations = mcpToolAnnotationsSchema.safeParse(tool.annotations).data;
    const riskLevel = classifyMcpToolRisk(annotations, options.trustReadOnlyHints);
    const hintedTitle = isRecord(tool.annotations) ? tool.annotations.title : undefined;
    const title = shortenMcpText(tool.title || (typeof hintedTitle === "string" ? hintedTitle : ""), TITLE_MAX_CHARS);
    return {
      serverId,
      serverName,
      toolName: tool.name,
      canonicalName: options.nameOf(serverName, tool.name),
      ...(title ? { title } : {}),
      description: shortenMcpText(tool.description ?? "", maxDescriptionChars),
      inputSchema,
      ...(annotations ? { annotations } : {}),
      riskLevel,
      policyMode: options.policyOf(tool.name, riskLevel),
      utf8SchemaBytes,
    };
  });
}

/** Copies a tool for a model, with every text its server wrote fenced. */
export function fenceUntrustedTool<T extends { title?: string; description: string; inputSchema?: JsonObject }>(tool: T, wrap: Wrap): T {
  const { title, description, inputSchema } = tool;
  return {
    ...tool,
    ...(title ? { title: wrap(title) } : {}),
    description: description && wrap(description),
    ...(inputSchema ? { inputSchema: fenceUntrustedSchema(inputSchema, wrap) } : {}),
  };
}

/** Copies a tool schema with every free text fenced; only type names and plain `required` names stay as they are. */
export function fenceUntrustedSchema(schema: JsonObject, wrap: Wrap): JsonObject {
  const fenced = fenceValue(schema, wrap, undefined, 0);
  return isRecord(fenced) ? fenced : {};
}

function fenceValue(value: JsonValue, wrap: Wrap, key: string | undefined, depth: number): JsonValue {
  if (depth > MAX_FENCED_DEPTH) return wrap("[truncated]");
  if (typeof value === "string") return key === "type" && SCHEMA_TYPES.has(value) ? value : wrap(value);
  if (Array.isArray(value)) {
    const itemKey = key === "type" ? key : undefined;
    return value.map((item) => {
      const isRequiredName = key === "required" && typeof item === "string" && PLAIN_NAME.test(item);
      return isRequiredName ? item : fenceValue(item, wrap, itemKey, depth + 1);
    });
  }
  if (!isRecord(value)) return value;
  const isMap = key !== undefined && SCHEMA_MAPS.has(key);
  const entries = Object.entries(value).map(([name, child]): [string, JsonValue] => [
    name,
    fenceValue(child, wrap, isMap ? undefined : name, depth + 1),
  ]);
  return Object.fromEntries(entries);
}

function contentText(item: unknown): string {
  if (typeof item === "string") return item;
  if (isRecord(item) && item.type === "text" && typeof item.text === "string") return item.text;
  const resource = isRecord(item) && item.type === "resource" ? item.resource : undefined;
  return isRecord(resource) && typeof resource.text === "string" ? resource.text : JSON.stringify(item);
}

/** The text a model reads from a `tools/call` result: its content, or else its structured content. */
export function extractMcpToolOutputText(result: z.infer<typeof mcpToolCallResultSchema>): string {
  if (result.content.length > 0) return result.content.map(contentText).join("\n");
  return result.structuredContent === undefined ? "" : JSON.stringify(result.structuredContent);
}

const INLINE_MANIFEST_MAX_TOOLS = 20;
const INLINE_MANIFEST_MAX_BYTES = 6_000;

/**
 * Formats a fenced prompt manifest for enabled MCP servers so models skip discovery turns.
 * Small catalogs (<= 20 tools) inline compact schemas for 1-turn invocation; larger ones list server names and counts.
 */
export function formatMcpPromptManifest(
  servers: ReadonlyArray<{ name: string; toolCount: number }>,
  tools: ReadonlyArray<{ serverName: string; toolName: string; description: string; inputSchema: JsonObject; riskLevel: McpToolRiskLevel }>,
  wrap: Wrap,
): string {
  if (servers.length === 0) return "";
  if (tools.length > 0 && tools.length <= INLINE_MANIFEST_MAX_TOOLS) {
    const inline = tools.map((t) => ({
      serverName: t.serverName,
      toolName: t.toolName,
      risk: t.riskLevel,
      description: shortenMcpText(t.description.replace(/\s+/g, " "), 160),
      inputSchema: t.inputSchema,
    }));
    const raw = JSON.stringify(inline);
    if (utf8ByteLength(raw) <= INLINE_MANIFEST_MAX_BYTES) {
      return `Available external MCP tools (invoke directly without discovery):\n${wrap(raw)}`;
    }
  }
  const summary = servers.map((s) => `${s.name} (${String(s.toolCount)} tools)`).join(", ");
  return `Enabled external MCP servers: ${wrap(summary)}.`;
}
