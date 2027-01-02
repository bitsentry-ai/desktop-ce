import { z } from "zod";
import type { JsonObject, JsonValue } from "../../shared/json";
import { isRecord } from "../../shared/values";
import { parseCredentialDestination, type McpExecutionCertainty } from "./mcp-policy";
import { utf8ByteLength } from "./utf8-byte-length";

const LEGACY_SSE_VERSION = "2024-11-05";
const MODERN_VERSION = "2026-07-28";
const STREAMABLE_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const KNOWN_VERSIONS = new Set([MODERN_VERSION, "2025-11-25", "2025-06-18", "2025-03-26", LEGACY_SSE_VERSION]);
const EVENT_STREAM = "text/event-stream";
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const UNREADABLE_RPC_ERROR = { code: -32603, message: "MCP server returned an unreadable error" };
const NO_CONN_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);
const initSchema = z.object({
  protocolVersion: z.string(),
  serverInfo: z.object({ name: z.string(), version: z.string() }).optional().catch(undefined),
});

type McpHttpErrorCode =
  | "invalid_destination" | "ssrf_blocked" | "redirect_blocked" | "cross_origin_endpoint"
  | "circuit_open" | "backpressure" | "unauthorized" | "session_expired" | "response_too_large"
  | "http_error" | "protocol_error" | "rpc_error" | "timeout" | "cancelled" | "network_error";

interface ErrorDetails { statusCode?: number; rpcCode?: number; wwwAuthenticate?: string; supportedVersions?: readonly string[]; cause?: unknown }
interface Dispatch { readonly afterSend: McpExecutionCertainty; certainty: McpExecutionCertainty }
interface RpcReply { id: number | string; result?: JsonValue; error?: { code: number; message: string; data?: JsonValue } }
interface PendingReply { maxBytes: number; dispatch: Dispatch; resolve: (r: RpcReply) => void; reject: (e: McpHttpError) => void }
interface ReadLimits { maxBytes: number; maxStreamBytes: number; certainty: McpExecutionCertainty; signal: AbortSignal }

/** Failure of an MCP HTTP exchange, with whether the tool could already have run. */
export class McpHttpError extends Error {
  readonly statusCode?: number;
  readonly rpcCode?: number;
  readonly wwwAuthenticate?: string;
  readonly supportedVersions?: readonly string[];

  constructor(readonly code: McpHttpErrorCode, readonly certainty: McpExecutionCertainty, message: string, details: ErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "McpHttpError";
    this.statusCode = details.statusCode;
    this.rpcCode = details.rpcCode;
    this.wwwAuthenticate = details.wwwAuthenticate;
    this.supportedVersions = details.supportedVersions;
  }
}

/** Connection settings of one remote MCP server. */
export interface McpHttpServerConfig {
  name: string;
  url: string;
  transport?: "streamable-http" | "sse";
  headers?: Readonly<Record<string, string>>;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  poolKey?: string;
  getAuthorizationHeader?: () => Promise<string | undefined>;
  refreshAuthorization?: (failedHeader: string | undefined, wwwAuthenticate: string | undefined) => Promise<string | undefined>;
}

/** What the server reported during the handshake. */
export interface McpHttpSessionInfo { protocolVersion: string; serverInfo?: { name: string; version: string } }
export interface McpHttpSessionEnvironment { fetchImpl: typeof fetch; clientInfo: { name: string; version: string }; parseDestination: (rawUrl: string) => URL; maxStreamBytes: number }

/** Parses an MCP URL and rejects anything but HTTPS or loopback HTTP. */
export function requireMcpDestination(rawUrl: string): URL {
  const dest = parseCredentialDestination(rawUrl);
  if (!dest.ok) throw new McpHttpError("invalid_destination", "not_run", dest.reason);
  return dest.url;
}

export function abortError({ reason }: AbortSignal, certainty: McpExecutionCertainty): McpHttpError {
  const isTimeout = reason instanceof Error && reason.name === "TimeoutError";
  return new McpHttpError(isTimeout ? "timeout" : "cancelled", certainty, isTimeout ? "MCP request timed out" : "MCP request cancelled", { cause: reason });
}

function mapCause(cur: unknown, certainty: McpExecutionCertainty, cause: unknown): McpHttpError | undefined {
  if (cur instanceof McpHttpError) return cur;
  if (!isRecord(cur)) return undefined;
  const code = typeof cur.code === "string" ? cur.code : "";
  if (NO_CONN_CODES.has(code)) return new McpHttpError("network_error", "not_run", "MCP server could not be reached", { cause });
  if (code === "UND_ERR_CONNECT_TIMEOUT") return new McpHttpError("timeout", "not_run", "MCP connection timed out", { cause });
  if (code === "UND_ERR_HEADERS_OVERFLOW" || code === "HPE_HEADER_OVERFLOW") return new McpHttpError("response_too_large", certainty, "MCP response headers exceeded limit", { cause });
  if (cur.name === "TimeoutError" || cur.name === "AbortError" || code === "UND_ERR_HEADERS_TIMEOUT") return new McpHttpError("timeout", certainty, "MCP request timed out", { cause });
  return undefined;
}

/** Maps any thrown value to an {@link McpHttpError}, looking through nested fetch causes. */
export function toMcpHttpError(error: unknown, certainty: McpExecutionCertainty, signal?: AbortSignal): McpHttpError {
  if (error instanceof McpHttpError) return error;
  if (signal?.aborted) return abortError(signal, certainty);
  let cur: unknown = error;
  for (let depth = 0; depth < 12 && isRecord(cur); depth += 1) {
    const mapped = mapCause(cur, certainty, error);
    if (mapped) return mapped;
    cur = cur.cause;
  }
  return new McpHttpError("network_error", certainty, "MCP network request failed", { cause: error });
}

/** A signal that aborts after `timeoutMs` or together with `caller`; `stop` releases both once the work is done. */
export function startDeadline(timeoutMs: number, caller?: AbortSignal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException("The operation timed out", "TimeoutError")), timeoutMs);
  timer.unref();
  const onAbort = () => ctrl.abort(caller?.reason);
  if (caller?.aborted) onAbort();
  else caller?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ctrl.signal,
    stop: () => {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onAbort);
    },
  };
}

/** Settles with the task, or rejects as soon as the signal aborts; a function reads the certainty at that moment. */
export function raceAbort<T>(task: Promise<T>, signal: AbortSignal | undefined, certainty: McpExecutionCertainty | (() => McpExecutionCertainty)): Promise<T> {
  if (!signal) return task;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal, typeof certainty === "function" ? certainty() : certainty));
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

const discard = ({ body }: Response): Promise<void> => (body ? body.cancel().catch(() => undefined) : Promise.resolve());
const mediaType = ({ headers }: Response) => (headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
const tooLarge = (c: McpExecutionCertainty) => new McpHttpError("response_too_large", c, "MCP response exceeded limit");
const isModernFallback = (e: McpHttpError) =>
  e.rpcCode === -32601 || e.rpcCode === -32020 || (e.rpcCode === -32022 && e.supportedVersions?.includes(MODERN_VERSION) === true) || (e.code === "http_error" && e.statusCode === 405);
const isVersionRejected = (e: McpHttpError) =>
  (e.code === "http_error" && e.statusCode === 400) || (e.code === "rpc_error" && (e.rpcCode === -32602 || e.rpcCode === -32022 || /protocol|version|unsupported/i.test(e.message)));

function routingHeaderValue(value: string): string {
  if (!value.startsWith("=?base64?") && value === value.trim() && /^[\x20-\x7e]*$/.test(value)) return value;
  return `=?base64?${btoa(Array.from(new TextEncoder().encode(value), (b) => String.fromCharCode(b)).join(""))}?=`;
}

async function readChunks(body: ReadableStream<Uint8Array>, maxBytes: number, { certainty, signal }: ReadLimits, onChunk: (chunk: Uint8Array) => boolean): Promise<boolean> {
  const reader = body.getReader();
  const cancel = () => reader.cancel().catch(() => undefined);
  let total = 0;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const chunk = signal.aborted ? undefined : await reader.read();
      if (signal.aborted) throw abortError(signal, certainty);
      if (!chunk || chunk.done) return false;
      total += chunk.value.byteLength;
      if (total > maxBytes) throw tooLarge(certainty);
      if (onChunk(chunk.value)) return true;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await cancel();
  }
}

async function readSseEvents(body: ReadableStream<Uint8Array>, limits: ReadLimits, onEvent: (event: string, data: string) => boolean): Promise<void> {
  const decoder = new TextDecoder();
  let buf = "";
  let endedOnCr = false;
  let event = "message";
  let data: string | null = null;
  let eventBytes = 0;
  const emit = () => {
    const out = data !== null && onEvent(event, data);
    event = "message";
    data = null;
    eventBytes = 0;
    return out;
  };
  const consumeLine = (line: string): boolean => {
    if (!line) return emit();
    if (line.startsWith(":")) return false;
    eventBytes += utf8ByteLength(line);
    if (eventBytes > limits.maxBytes) throw tooLarge(limits.certainty);
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const raw = colon === -1 ? "" : line.slice(colon + 1);
    const val = raw.startsWith(" ") ? raw.slice(1) : raw;
    if (field === "data") data = data === null ? val : `${data}\n${val}`;
    else if (field === "event") event = val || "message";
    return false;
  };
  const push = (rawText: string): boolean => {
    if (rawText.length === 0) return false;
    const text = endedOnCr && rawText.startsWith("\n") ? rawText.slice(1) : rawText;
    endedOnCr = rawText.endsWith("\r");
    buf += text.replace(/\r\n?/g, "\n");
    for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (consumeLine(line)) return true;
    }
    if (buf.startsWith(":")) buf = ":";
    else if (eventBytes + utf8ByteLength(buf) > limits.maxBytes) throw tooLarge(limits.certainty);
    return false;
  };
  const stopped = await readChunks(body, limits.maxStreamBytes, limits, (chunk) => push(decoder.decode(chunk, { stream: true })));
  if (!stopped && !push(decoder.decode())) {
    if (buf) consumeLine(buf);
    emit();
  }
}

async function readText(response: Response, limits: ReadLimits): Promise<string> {
  if (!response.body) return "";
  const len = response.headers.has("content-encoding") ? null : response.headers.get("content-length")?.trim();
  if (len && /^\d+$/.test(len) && Number(len) > limits.maxBytes) {
    await discard(response);
    throw tooLarge(limits.certainty);
  }
  const decoder = new TextDecoder();
  let text = "";
  await readChunks(response.body, limits.maxBytes, limits, (chunk) => {
    text += decoder.decode(chunk, { stream: true });
    return false;
  });
  return text + decoder.decode();
}

function isUsableJson(v: unknown, depth: number): v is JsonValue {
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "object" || v === null) return true;
  return depth > 0 && (Array.isArray(v) ? v : Object.values(v)).every((c) => isUsableJson(c, depth - 1));
}

function parseRpcReply(m: JsonValue): RpcReply | undefined {
  if (!isRecord(m) || m.method !== undefined) return undefined;
  const { id, result, error } = m;
  if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) return undefined;
  if (error === undefined) return { id, result };
  if (isRecord(error) && Number.isSafeInteger(error.code) && typeof error.message === "string") {
    return { id, result, error: { code: Number(error.code), message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) } };
  }
  return { id, result, error: UNREADABLE_RPC_ERROR };
}

function parseRpcReplies(text: string, certainty: McpExecutionCertainty): RpcReply[] {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch (cause) {
    throw new McpHttpError("protocol_error", certainty, "Invalid JSON from MCP server", { cause });
  }
  if (!isUsableJson(decoded, 100)) throw new McpHttpError("protocol_error", certainty, "MCP response is not usable JSON");
  return (Array.isArray(decoded) ? decoded : [decoded]).flatMap((m) => parseRpcReply(m) ?? []);
}

async function readErrorDetails(response: Response, signal: AbortSignal): Promise<ErrorDetails> {
  if (!response.body || mediaType(response) !== "application/json") {
    await discard(response);
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(await readText(response, { maxBytes: 8_192, maxStreamBytes: 8_192, certainty: "not_run", signal }));
    const err = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
    const rpcCode = err && Number.isSafeInteger(err.code) ? Number(err.code) : undefined;
    const raw = err && isRecord(err.data) && Array.isArray(err.data.supported) ? err.data.supported : undefined;
    return { rpcCode, supportedVersions: raw?.filter((v): v is string => typeof v === "string") };
  } catch {
    return {};
  }
}

/** One handshaken connection over Streamable HTTP, stateless HTTP or legacy SSE. */
export class McpHttpSession {
  info: McpHttpSessionInfo | undefined;
  expired = false;
  stateless = false;
  private endpoint = "";
  private sessionId: string | undefined;
  private nextId = 1;
  private lastHeaders = new Headers();
  private readonly pending = new Map<number, PendingReply>();
  private readonly stream = new AbortController();
  private readonly legacy: boolean;

  constructor(private readonly env: McpHttpSessionEnvironment, transport: McpHttpServerConfig["transport"]) {
    this.legacy = transport === "sse";
  }

  async open(config: McpHttpServerConfig, signal: AbortSignal, preferred?: { version?: string; stateless?: boolean }): Promise<void> {
    const url = this.env.parseDestination(config.url);
    this.endpoint = url.toString();
    if (this.legacy) return this.openStream(config, url, signal);
    if (preferred?.stateless === true) {
      this.stateless = true;
      this.info = { protocolVersion: MODERN_VERSION };
      return;
    }
    let versions = STREAMABLE_VERSIONS;
    if (preferred?.version && STREAMABLE_VERSIONS.includes(preferred.version)) {
      versions = [preferred.version, ...STREAMABLE_VERSIONS.filter((v) => v !== preferred.version)];
    }
    await this.tryHandshake(config, versions, signal);
  }

  async request(config: McpHttpServerConfig, method: string, params: JsonObject, signal: AbortSignal, maxBytes = config.maxResponseBytes ?? DEFAULT_MAX_BYTES, version = this.info?.protocolVersion ?? MODERN_VERSION): Promise<JsonValue> {
    if (this.expired) throw new McpHttpError("session_expired", "not_run", "MCP event stream closed");
    const id = this.nextId++;
    const dispatch: Dispatch = { afterSend: method === "tools/call" ? "may_have_run" : "not_run", certainty: "not_run" };
    const toolName = typeof params.name === "string" ? params.name : undefined;
    let bodyParams: JsonObject = params;
    if (this.stateless) {
      bodyParams = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_VERSION, "io.modelcontextprotocol/clientInfo": this.env.clientInfo, "io.modelcontextprotocol/clientCapabilities": {} } };
    }
    const message = { jsonrpc: "2.0", id, method, params: bodyParams };
    let reply: RpcReply | undefined;
    try {
      if (this.legacy) reply = await this.exchangeStreamed(config, message, signal, dispatch, version, maxBytes, toolName);
      else reply = await this.postForReply(config, message, signal, dispatch, version, maxBytes, toolName);
      if (!reply) throw new McpHttpError("protocol_error", dispatch.afterSend, "MCP server sent no matching response");
      if (!reply.error) return reply.result ?? null;
      const { code: rpcCode, message: text, data } = reply.error;
      const supportedVersions = isRecord(data) && Array.isArray(data.supported) ? data.supported.filter((v): v is string => typeof v === "string") : undefined;
      throw new McpHttpError("rpc_error", rpcCode === -32601 ? "not_run" : dispatch.afterSend, text, { rpcCode, supportedVersions });
    } catch (error) {
      const failure = toMcpHttpError(error, dispatch.certainty, signal);
      if (failure.code === "session_expired" || (this.stateless && failure.code === "http_error" && (failure.statusCode === 404 || failure.statusCode === 405))) {
        this.expired = true;
        this.sessionId = undefined;
      }
      throw failure;
    }
  }

  async close(): Promise<void> {
    this.stream.abort();
    if (this.sessionId === undefined) return;
    const headers = new Headers(this.lastHeaders);
    headers.set("mcp-session-id", this.sessionId);
    headers.delete("content-type");
    this.sessionId = undefined;
    await this.env.fetchImpl(this.endpoint, { method: "DELETE", redirect: "manual", headers, signal: AbortSignal.timeout(2_000) }).then(discard).catch(() => undefined);
  }

  private async tryHandshake(config: McpHttpServerConfig, versions: readonly string[], signal: AbortSignal): Promise<void> {
    let last: McpHttpError | undefined;
    for (const v of versions) {
      try {
        await this.handshake(config, v, signal);
        return;
      } catch (error) {
        last = toMcpHttpError(error, "not_run", signal);
        this.sessionId = undefined;
        if (isModernFallback(last)) {
          this.stateless = true;
          this.info = { protocolVersion: MODERN_VERSION };
          return;
        }
        if (!isVersionRejected(last)) throw last;
      }
    }
    if (last) throw last;
  }

  private async handshake(config: McpHttpServerConfig, version: string, signal: AbortSignal): Promise<void> {
    const { data } = initSchema.safeParse(await this.request(config, "initialize", { protocolVersion: version, capabilities: {}, clientInfo: this.env.clientInfo }, signal, undefined, version));
    if (!data || !KNOWN_VERSIONS.has(data.protocolVersion)) throw new McpHttpError("protocol_error", "not_run", "Invalid MCP initialize response");
    this.info = data;
    await discard(await this.send(config, { jsonrpc: "2.0", method: "notifications/initialized", params: {} }, signal, { afterSend: "not_run", certainty: "not_run" }, data.protocolVersion));
  }

  private async openStream(config: McpHttpServerConfig, url: URL, signal: AbortSignal): Promise<void> {
    const res = await raceAbort(this.send(config, undefined, this.stream.signal, { afterSend: "not_run", certainty: "not_run" }), signal, "not_run");
    if (mediaType(res) !== EVENT_STREAM || !res.body) {
      await discard(res);
      throw new McpHttpError("protocol_error", "not_run", "MCP server did not open an event stream");
    }
    const { body } = res;
    const endpoint = new Promise<string>((resolve, reject) => {
      void this.pump(body, config.maxResponseBytes ?? DEFAULT_MAX_BYTES, (target) => {
        const parsed = URL.canParse(target, url.href) ? new URL(target, url) : null;
        if (parsed?.origin !== url.origin) {
          reject(new McpHttpError("cross_origin_endpoint", "not_run", "MCP event stream endpoint must be same-origin"));
          return;
        }
        try {
          resolve(this.env.parseDestination(parsed.toString()).toString());
        } catch (error) {
          reject(toMcpHttpError(error, "not_run"));
        }
      }).then(reject);
    });
    this.endpoint = await raceAbort(endpoint, signal, "not_run");
    await this.handshake(config, LEGACY_SSE_VERSION, signal);
  }

  private async pump(body: ReadableStream<Uint8Array>, maxBytes: number, onEndpoint: (target: string) => void): Promise<McpHttpError> {
    let cause: unknown;
    let received = 0;
    let hasEndpoint = false;
    try {
      await readSseEvents(body, { maxBytes, maxStreamBytes: Number.POSITIVE_INFINITY, certainty: "may_have_run", signal: this.stream.signal }, (event, data) => {
        if (!hasEndpoint) {
          hasEndpoint = event === "endpoint";
          if (hasEndpoint) onEndpoint(data.trim());
          return false;
        }
        const bytes = utf8ByteLength(data);
        received += bytes;
        if (received > this.env.maxStreamBytes) return true;
        if (event === "message" && data.trim()) this.deliver(data, bytes);
        return false;
      });
    } catch (error) {
      cause = error;
    }
    this.expired = true;
    const oversize = cause instanceof McpHttpError && cause.code === "response_too_large";
    for (const { reject, dispatch } of this.pending.values()) {
      reject(new McpHttpError(oversize ? "response_too_large" : "session_expired", dispatch.certainty, oversize ? "MCP response exceeded limit" : "MCP event stream closed", { cause }));
    }
    this.pending.clear();
    this.stream.abort();
    if (cause instanceof McpHttpError) return new McpHttpError(cause.code, "not_run", cause.message, { cause });
    return new McpHttpError("network_error", "not_run", "MCP event stream closed before its endpoint", { cause });
  }

  private deliver(data: string, bytes: number): void {
    let replies: RpcReply[];
    try {
      replies = parseRpcReplies(data, "may_have_run");
    } catch {
      return;
    }
    for (const reply of replies) {
      const waiting = typeof reply.id === "number" ? this.pending.get(reply.id) : undefined;
      if (waiting && bytes <= waiting.maxBytes) waiting.resolve(reply);
      else waiting?.reject(tooLarge(waiting.dispatch.certainty));
    }
  }

  private async exchangeStreamed(config: McpHttpServerConfig, message: JsonObject & { id: number; method: string }, signal: AbortSignal, dispatch: Dispatch, version: string, maxBytes: number, toolName?: string): Promise<RpcReply | undefined> {
    const streamed = new Promise<RpcReply>((resolve, reject) => {
      this.pending.set(message.id, { maxBytes, dispatch, resolve, reject });
    });
    streamed.catch(() => undefined);
    const direct = this.postForReply(config, message, signal, dispatch, version, maxBytes, toolName);
    try {
      return await raceAbort(Promise.race([streamed, direct.then((r) => r ?? streamed)]), signal, () => dispatch.certainty);
    } finally {
      this.pending.delete(message.id);
    }
  }

  private async postForReply(config: McpHttpServerConfig, message: JsonObject & { id: number; method: string }, signal: AbortSignal, dispatch: Dispatch, version: string, maxBytes: number, toolName?: string): Promise<RpcReply | undefined> {
    const res = await this.send(config, message, signal, dispatch, version, toolName);
    const type = mediaType(res);
    if (!this.legacy) this.sessionId = res.headers.get("mcp-session-id") ?? this.sessionId;
    if (res.status === 202 || res.status === 204 || !res.body || (this.legacy && type !== "application/json" && type !== EVENT_STREAM)) {
      await discard(res);
      return undefined;
    }
    const limits: ReadLimits = { maxBytes, maxStreamBytes: this.env.maxStreamBytes, certainty: dispatch.afterSend, signal };
    if (type !== EVENT_STREAM) {
      const text = await readText(res, limits);
      return text.trim() ? parseRpcReplies(text, limits.certainty).find((r) => r.id === message.id) : undefined;
    }
    let found: RpcReply | undefined;
    await readSseEvents(res.body, limits, (event, data) => {
      if (event === "message" && data.trim()) found = parseRpcReplies(data, limits.certainty).find((r) => r.id === message.id);
      return found !== undefined;
    });
    if (found) return found;
    throw new McpHttpError("network_error", limits.certainty, "MCP stream ended before its response");
  }

  private async resolveAuth(fn: () => Promise<string | undefined>, signal: AbortSignal): Promise<string | undefined> {
    try {
      return await raceAbort(fn(), signal, "not_run");
    } catch (cause) {
      if (signal.aborted) throw cause;
      throw new McpHttpError("unauthorized", "not_run", "MCP authorization could not be prepared", { cause });
    }
  }

  private async send(config: McpHttpServerConfig, message: (JsonObject & { method: string }) | undefined, signal: AbortSignal, dispatch: Dispatch, version = LEGACY_SSE_VERSION, toolName?: string): Promise<Response> {
    const method = message ? "POST" : "GET";
    const body = message && JSON.stringify(message);
    let auth = config.getAuthorizationHeader ? await this.resolveAuth(config.getAuthorizationHeader, signal) : undefined;
    for (let refreshed = false; ; refreshed = true) {
      const headers = this.headersFor(config, auth, version, message?.method, toolName);
      this.lastHeaders = headers;
      signal.throwIfAborted();
      dispatch.certainty = dispatch.afterSend;
      const res = await this.env.fetchImpl(this.endpoint, { method, body, headers, redirect: "manual", signal });
      if (res.ok) return res;
      let details: ErrorDetails = {};
      if (res.status === 400 || res.status === 404) details = await readErrorDetails(res, signal);
      else await discard(res);
      const failure = this.statusError(res, method === "POST", dispatch.afterSend, details);
      if (failure.code !== "unauthorized" || refreshed || !config.refreshAuthorization) throw failure;
      dispatch.certainty = "not_run";
      const failed = auth;
      const refresh = config.refreshAuthorization;
      auth = await this.resolveAuth(() => refresh(failed, failure.wwwAuthenticate), signal);
      if (!auth) throw failure;
    }
  }

  private headersFor(config: McpHttpServerConfig, auth: string | undefined, version: string, rpcMethod?: string, toolName?: string): Headers {
    const headers = new Headers(config.headers);
    if (rpcMethod === undefined) headers.set("accept", EVENT_STREAM);
    else {
      headers.set("accept", `application/json, ${EVENT_STREAM}`);
      headers.set("content-type", "application/json");
      headers.set("mcp-protocol-version", version);
      if (this.stateless) {
        headers.set("mcp-method", rpcMethod);
        if (toolName !== undefined) headers.set("mcp-name", routingHeaderValue(toolName));
      }
      if (this.sessionId !== undefined) headers.set("mcp-session-id", this.sessionId);
    }
    if (auth) headers.set("authorization", auth);
    return headers;
  }

  private statusError({ status, headers }: Response, isPost: boolean, certainty: McpExecutionCertainty, details: ErrorDetails): McpHttpError {
    if (status >= 300 && status < 400) return new McpHttpError("redirect_blocked", status === 307 || status === 308 ? "not_run" : certainty, "MCP redirect blocked", { statusCode: status });
    if (status === 401) return new McpHttpError("unauthorized", "not_run", "MCP server returned 401", { statusCode: status, wwwAuthenticate: headers.get("www-authenticate") ?? undefined });
    if (status === 400 && (details.rpcCode === -32020 || details.rpcCode === -32022)) return new McpHttpError("http_error", "not_run", `MCP server returned ${String(status)}`, { statusCode: status, ...details });
    if (isPost && (this.legacy || this.sessionId !== undefined) && (status === 404 || status === 400)) return new McpHttpError("session_expired", certainty, "MCP session expired", { statusCode: status });
    const mayHaveRun = status >= 500 || status === 408 || status === 400;
    return new McpHttpError("http_error", mayHaveRun ? certainty : "not_run", `MCP server returned ${String(status)}`, { statusCode: status, ...details });
  }
}
