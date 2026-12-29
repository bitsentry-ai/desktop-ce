import { z } from "zod";
import type { JsonObject, JsonValue } from "../../shared/json";
import { isRecord } from "../../shared/values";
import { parseCredentialDestination, type McpExecutionCertainty } from "./mcp-policy";
import { utf8ByteLength } from "./utf8-byte-length";

const LEGACY_SSE_VERSION = "2024-11-05";
const LATEST_VERSION = "2026-07-28";
const STREAMABLE_VERSIONS = [LATEST_VERSION, "2025-11-25", "2025-06-18", "2025-03-26"];
const KNOWN_VERSIONS = new Set([...STREAMABLE_VERSIONS, LEGACY_SSE_VERSION]);
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const GOODBYE_TIMEOUT_MS = 2_000;
const MAX_JSON_DEPTH = 100;
const MAX_CAUSE_DEPTH = 12;
const EVENT_STREAM = "text/event-stream";
const UNREADABLE_RPC_ERROR = { code: -32603, message: "MCP server returned an unreadable error" };
const initializeResultSchema = z.object({
  protocolVersion: z.string(),
  serverInfo: z.object({ name: z.string(), version: z.string() }).optional().catch(undefined),
});

type McpHttpErrorCode =
  | "invalid_destination"
  | "ssrf_blocked"
  | "redirect_blocked"
  | "cross_origin_endpoint"
  | "circuit_open"
  | "backpressure"
  | "unauthorized"
  | "session_expired"
  | "response_too_large"
  | "http_error"
  | "protocol_error"
  | "rpc_error"
  | "timeout"
  | "cancelled"
  | "network_error";

/** Failure of an MCP HTTP exchange, with whether the tool could already have run. */
export class McpHttpError extends Error {
  readonly statusCode?: number;
  readonly rpcCode?: number;
  readonly wwwAuthenticate?: string;

  constructor(
    readonly code: McpHttpErrorCode,
    readonly certainty: McpExecutionCertainty,
    message: string,
    details: { statusCode?: number; rpcCode?: number; wwwAuthenticate?: string; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "McpHttpError";
    this.statusCode = details.statusCode;
    this.rpcCode = details.rpcCode;
    this.wwwAuthenticate = details.wwwAuthenticate;
  }
}

/** Connection settings of one remote MCP server. */
export interface McpHttpServerConfig {
  name: string;
  url: string;
  transport?: "streamable-http" | "sse";
  headers?: HeaderRecord;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Isolates pooled sessions; defaults to transport, name and URL. */
  poolKey?: string;
  getAuthorizationHeader?: () => Promise<string | undefined>;
  refreshAuthorization?: (
    failedHeader: string | undefined,
    wwwAuthenticate: string | undefined,
  ) => Promise<string | undefined>;
}

/** What the server reported during the handshake. */
export interface McpHttpSessionInfo {
  protocolVersion: string;
  serverInfo?: { name: string; version: string };
}

export interface McpHttpSessionEnvironment {
  fetchImpl: typeof fetch;
  clientInfo: { name: string; version: string };
  parseDestination: (rawUrl: string) => URL;
  maxStreamBytes: number;
}

/** Whether the server can already have acted on one request; it changes when the request leaves this process. */
interface Dispatch {
  readonly afterSend: McpExecutionCertainty;
  certainty: McpExecutionCertainty;
}

interface SentHeaders {
  key: readonly unknown[];
  headers: HeaderRecord;
}

type RpcRequest = JsonObject & { id: number; method: string };

interface RpcReply {
  id: number | string;
  result?: JsonValue;
  error?: { code: number; message: string };
}

interface PendingReply {
  maxBytes: number;
  dispatch: Dispatch;
  resolve: (reply: RpcReply) => void;
  reject: (error: McpHttpError) => void;
}

interface ReadLimits {
  maxBytes: number;
  maxStreamBytes: number;
  certainty: McpExecutionCertainty;
  signal: AbortSignal;
}

type HeaderRecord = Readonly<Record<string, string>>;
type OnEvent = (event: string, data: string) => boolean;

const NO_HEADERS: HeaderRecord = {};
const lowercased = new WeakMap<HeaderRecord, HeaderRecord>();
const textDecoder = new TextDecoder();

/** Parses an MCP URL and rejects anything but HTTPS or loopback HTTP. */
export function requireMcpDestination(rawUrl: string): URL {
  const destination = parseCredentialDestination(rawUrl);
  if (!destination.ok) throw new McpHttpError("invalid_destination", "not_run", destination.reason);
  return destination.url;
}

export function abortError({ reason }: AbortSignal, certainty: McpExecutionCertainty): McpHttpError {
  const cause: unknown = reason;
  const isTimeout = cause instanceof Error && cause.name === "TimeoutError";
  if (isTimeout) return new McpHttpError("timeout", certainty, "MCP request timed out", { cause });
  return new McpHttpError("cancelled", certainty, "MCP request cancelled", { cause });
}

function classifyCause(
  { code, name }: { code?: unknown; name?: unknown },
  certainty: McpExecutionCertainty,
  cause: unknown,
): McpHttpError | null {
  switch (code) {
    case "ECONNREFUSED":
    case "ENOTFOUND":
    case "EAI_AGAIN":
    case "ENETUNREACH":
    case "EHOSTUNREACH":
      return new McpHttpError("network_error", "not_run", "MCP server could not be reached", { cause });
    case "UND_ERR_CONNECT_TIMEOUT":
      return new McpHttpError("timeout", "not_run", "MCP connection timed out", { cause });
    case "UND_ERR_HEADERS_OVERFLOW":
    case "HPE_HEADER_OVERFLOW":
      return new McpHttpError("response_too_large", certainty, "MCP response headers exceeded limit", { cause });
  }
  const isTimeout = name === "TimeoutError" || name === "AbortError" || code === "UND_ERR_HEADERS_TIMEOUT";
  return isTimeout ? new McpHttpError("timeout", certainty, "MCP request timed out", { cause }) : null;
}

/** Maps any thrown value to an {@link McpHttpError}, looking through nested fetch causes. */
export function toMcpHttpError(error: unknown, certainty: McpExecutionCertainty, signal?: AbortSignal): McpHttpError {
  if (error instanceof McpHttpError) return error;
  if (signal?.aborted) return abortError(signal, certainty);
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && isRecord(current); depth += 1) {
    if (current instanceof McpHttpError) return current;
    const classified = classifyCause(current, certainty, error);
    if (classified) return classified;
    current = current.cause;
  }
  return new McpHttpError("network_error", certainty, "MCP network request failed", { cause: error });
}

/** A signal that aborts after `timeoutMs` or together with `caller`; `stop` releases both once the work is done. */
export function startDeadline(timeoutMs: number, caller?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out", "TimeoutError"));
  }, timeoutMs);
  timer.unref();
  const onAbort = () => {
    controller.abort(caller?.reason);
  };
  if (caller?.aborted) onAbort();
  else caller?.addEventListener("abort", onAbort, { once: true });
  const stop = () => {
    clearTimeout(timer);
    caller?.removeEventListener("abort", onAbort);
  };
  return { signal: controller.signal, stop };
}

/** Settles with the task, or rejects as soon as the signal aborts; a function reads the certainty at that moment. */
export function raceAbort<T>(
  task: Promise<T>,
  signal: AbortSignal | undefined,
  certainty: McpExecutionCertainty | (() => McpExecutionCertainty),
): Promise<T> {
  if (!signal) return task;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortError(signal, typeof certainty === "function" ? certainty() : certainty));
    };
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export async function discardBody({ body }: Response): Promise<void> {
  await body?.cancel().catch(() => undefined);
}

function mediaType({ headers }: Response): string {
  const type = headers.get("content-type") ?? "";
  return type === "application/json" ? type : type.split(";")[0].trim().toLowerCase();
}

function tooLarge(certainty: McpExecutionCertainty): McpHttpError {
  return new McpHttpError("response_too_large", certainty, "MCP response exceeded limit");
}

/** Hands each chunk to `onChunk` until that returns true, or until the body ends and this returns false. */
async function readChunks(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  { certainty, signal }: ReadLimits,
  onChunk: (chunk: Uint8Array) => boolean,
): Promise<boolean> {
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

/** Splits server-sent events in linear time; every event has its own byte limit. */
class SseParser {
  private event = "message";
  private data: string | null = null;
  private line = "";
  private eventBytes = 0;
  private endedOnCr = false;

  constructor(
    private readonly maxEventBytes: number,
    private readonly certainty: McpExecutionCertainty,
    private readonly onEvent: OnEvent,
  ) {}

  /** Reads one piece of the stream; true once `onEvent` has what it wants. */
  push(chunk: string): boolean {
    if (chunk === "") return false;
    let text = this.endedOnCr && chunk.startsWith("\n") ? chunk.slice(1) : chunk;
    this.endedOnCr = chunk.endsWith("\r");
    if (text.includes("\r")) text = text.replace(/\r\n?/g, "\n");
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      if (this.line === "") {
        if (this.readLine(text, start, end)) return true;
      } else {
        this.keep(text.slice(start, end));
        if (this.finishLine()) return true;
      }
      start = end + 1;
    }
    if (start < text.length) this.keep(text.slice(start));
    return false;
  }

  finish(): void {
    if (this.line !== "") this.finishLine();
    this.takeEvent();
  }

  private keep(segment: string): void {
    if ((this.line || segment).startsWith(":")) {
      this.line = ":";
      return;
    }
    this.count(segment);
    this.line += segment;
  }

  private count(segment: string): void {
    this.eventBytes += utf8ByteLength(segment);
    if (this.eventBytes > this.maxEventBytes) throw tooLarge(this.certainty);
  }

  private finishLine(): boolean {
    const { line } = this;
    this.line = "";
    return this.readField(line, 0, line.length);
  }

  private readLine(text: string, start: number, end: number): boolean {
    if (end > start && text.charCodeAt(start) !== 58) this.count(text.slice(start, end));
    return this.readField(text, start, end);
  }

  private readField(text: string, start: number, end: number): boolean {
    if (start === end) return this.takeEvent();
    if (text.startsWith("data", start)) {
      const value = fieldValue(text, start + 4, end);
      if (value !== null) this.data = this.data === null ? value : `${this.data}\n${value}`;
    } else if (text.startsWith("event", start)) {
      const value = fieldValue(text, start + 5, end);
      if (value !== null) this.event = value || "message";
    }
    return false;
  }

  private takeEvent(): boolean {
    const { event, data } = this;
    this.event = "message";
    this.data = null;
    this.eventBytes = 0;
    return data !== null && this.onEvent(event, data);
  }
}

/** The value of a field whose name ends at `at`, or null when the line goes on with a longer name. */
function fieldValue(text: string, at: number, end: number): string | null {
  if (at === end) return "";
  if (at > end || text.charCodeAt(at) !== 58) return null;
  return text.slice(at + 1 < end && text.charCodeAt(at + 1) === 32 ? at + 2 : at + 1, end);
}

/** Hands each server-sent event to `onEvent` until that returns true or the stream ends. */
async function readSseEvents(body: ReadableStream<Uint8Array>, limits: ReadLimits, onEvent: OnEvent): Promise<void> {
  const parser = new SseParser(limits.maxBytes, limits.certainty, onEvent);
  const decoder = new TextDecoder();
  const stopped = await readChunks(body, limits.maxStreamBytes, limits, (chunk) =>
    parser.push(decoder.decode(chunk, { stream: true })),
  );
  if (!stopped && !parser.push(decoder.decode())) parser.finish();
}

/** Reads a whole body; one with a truthful length needs no stream reader. */
async function readText(response: Response, limits: ReadLimits): Promise<string> {
  const { headers, body } = response;
  if (!body) return "";
  const length = headers.has("content-encoding") ? null : headers.get("content-length");
  if (length !== null && Number(length) > limits.maxBytes) {
    await discardBody(response);
    throw tooLarge(limits.certainty);
  }
  if (length !== null && Number(length) <= limits.maxBytes) {
    const text = await response.text();
    if (utf8ByteLength(text) > limits.maxBytes) throw tooLarge(limits.certainty);
    return text;
  }
  const chunks: Uint8Array[] = [];
  await readChunks(body, limits.maxBytes, limits, (chunk) => {
    chunks.push(chunk);
    return false;
  });
  return textDecoder.decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
}

/** Checks what `JSON.parse` can still get wrong: numbers that overflowed and values nested too deeply. */
function isUsableJson(value: unknown, depthLeft: number): value is JsonValue {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || value === null) return true;
  if (depthLeft === 0) return false;
  if (Array.isArray(value)) {
    for (const child of value) if (!isUsableJson(child, depthLeft - 1)) return false;
  } else if (isRecord(value)) {
    for (const key in value) if (!isUsableJson(value[key], depthLeft - 1)) return false;
  }
  return true;
}

function toRpcReply(message: JsonValue): RpcReply | null {
  if (!isRecord(message) || message.method !== undefined) return null;
  const { id, result, error } = message;
  if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) return null;
  if (error === undefined) return { id, result };
  const isReadable = isRecord(error) && Number.isSafeInteger(error.code) && typeof error.message === "string";
  const readable = isReadable ? { code: Number(error.code), message: String(error.message) } : UNREADABLE_RPC_ERROR;
  return { id, result, error: readable };
}

/** Decodes the JSON-RPC replies in a message; notifications and server requests are skipped. */
function parseRpcReplies(text: string, certainty: McpExecutionCertainty): RpcReply[] {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch (cause) {
    throw new McpHttpError("protocol_error", certainty, "Invalid JSON from MCP server", { cause });
  }
  if (!isUsableJson(decoded, MAX_JSON_DEPTH)) {
    throw new McpHttpError("protocol_error", certainty, "MCP response is not usable JSON");
  }
  const replies: RpcReply[] = [];
  for (const message of Array.isArray(decoded) ? decoded : [decoded]) {
    const reply = toRpcReply(message);
    if (reply) replies.push(reply);
  }
  return replies;
}

/** Tells JSON-RPC messages apart from other events and from the empty ones that only carry a resume id. */
const carriesRpcMessage = (event: string, data: string) => event === "message" && data.trim() !== "";

/** Reads the reply to one request from a JSON or event-stream response body. */
async function readRpcReply(response: Response, id: number, limits: ReadLimits): Promise<RpcReply | undefined> {
  const { status, body } = response;
  if (status === 202 || status === 204 || !body) {
    await discardBody(response);
    return undefined;
  }
  const isWanted = (reply: RpcReply) => reply.id === id;
  if (mediaType(response) !== EVENT_STREAM) {
    const text = await readText(response, limits);
    return text.trim() ? parseRpcReplies(text, limits.certainty).find(isWanted) : undefined;
  }
  let found: RpcReply | undefined;
  await readSseEvents(body, limits, (event, data) => {
    if (carriesRpcMessage(event, data)) found = parseRpcReplies(data, limits.certainty).find(isWanted);
    return found !== undefined;
  });
  if (found) return found;
  throw new McpHttpError("network_error", limits.certainty, "MCP stream ended before its response");
}

/** Builds request headers; later sources win and authorization always wins. */
export function buildMcpHeaders(
  { headers = NO_HEADERS }: McpHttpServerConfig,
  authorization: string | undefined,
  protocolHeaders: HeaderRecord = NO_HEADERS,
) {
  let configured = lowercased.get(headers);
  if (!configured) {
    configured = Object.fromEntries(new Headers(headers));
    lowercased.set(headers, configured);
  }
  return { ...configured, ...protocolHeaders, ...(authorization ? { authorization } : {}) };
}

function dispatchFor(method: string): Dispatch {
  return { afterSend: method === "tools/call" ? "may_have_run" : "not_run", certainty: "not_run" };
}

async function authorize(
  callback: () => Promise<string | undefined>,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    return await raceAbort(callback(), signal, "not_run");
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw new McpHttpError("unauthorized", "not_run", "MCP authorization could not be prepared", { cause });
  }
}

function lacksInitialize({ code, rpcCode, statusCode }: McpHttpError): boolean {
  if (code === "rpc_error") return rpcCode === -32601;
  return code === "http_error" && (statusCode === 404 || statusCode === 405);
}

function rejectsVersion({ code, rpcCode, statusCode, message }: McpHttpError): boolean {
  if (code === "http_error") return statusCode === 400;
  return code === "rpc_error" && (rpcCode === -32602 || /protocol|version|unsupported/i.test(message));
}

/** One handshaken connection over Streamable HTTP, stateless HTTP or legacy SSE. */
export class McpHttpSession {
  info: McpHttpSessionInfo | undefined;
  expired = false;
  private endpoint = "";
  private sessionId: string | undefined;
  private stateless = false;
  private nextId = 1;
  private sent: SentHeaders = { key: [], headers: NO_HEADERS };
  private readonly pending = new Map<number, PendingReply>();
  private readonly stream = new AbortController();
  private readonly legacy: boolean;

  constructor(
    private readonly environment: McpHttpSessionEnvironment,
    transport: McpHttpServerConfig["transport"],
  ) {
    this.legacy = transport === "sse";
  }

  async open(config: McpHttpServerConfig, signal: AbortSignal): Promise<void> {
    const url = this.environment.parseDestination(config.url);
    if (this.legacy) await this.openStream(config, url, signal);
    else await this.negotiate(config, url, signal);
  }

  async request(
    config: McpHttpServerConfig,
    method: string,
    params: JsonObject,
    signal: AbortSignal,
    maxBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    version = this.info?.protocolVersion ?? LATEST_VERSION,
  ): Promise<JsonValue> {
    if (this.expired) throw new McpHttpError("session_expired", "not_run", "MCP event stream closed");
    const id = this.nextId++;
    const dispatch = dispatchFor(method);
    const { afterSend } = dispatch;
    const message = { jsonrpc: "2.0", id, method, params: this.withClientMetadata(params) };
    const exchange = this.legacy ? "exchangeStreamed" : "postForReply";
    try {
      const reply = await this[exchange](config, message, signal, dispatch, version, maxBytes);
      if (!reply) throw new McpHttpError("protocol_error", afterSend, "MCP server sent no matching response");
      if (!reply.error) return reply.result ?? null;
      const { code: rpcCode, message: text } = reply.error;
      const neverStarted = rpcCode === -32601 || rpcCode === -32602;
      throw new McpHttpError("rpc_error", neverStarted ? "not_run" : afterSend, text, { rpcCode });
    } catch (error) {
      const failure = toMcpHttpError(error, dispatch.certainty, signal);
      if (failure.code === "session_expired") {
        this.expired = true;
        this.sessionId = undefined;
      }
      throw failure;
    }
  }

  async close(): Promise<void> {
    this.stream.abort();
    if (this.sessionId === undefined) return;
    const headers = new Headers({ ...this.sent.headers, "mcp-session-id": this.sessionId });
    headers.delete("content-type");
    this.sessionId = undefined;
    const signal = AbortSignal.timeout(GOODBYE_TIMEOUT_MS);
    await this.environment
      .fetchImpl(this.endpoint, { method: "DELETE", redirect: "manual", headers, signal })
      .then(discardBody)
      .catch(() => undefined);
  }

  private withClientMetadata(params: JsonObject): JsonObject {
    if (!this.stateless) return params;
    return {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": LATEST_VERSION,
        "io.modelcontextprotocol/clientInfo": this.environment.clientInfo,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
  }

  private async negotiate(config: McpHttpServerConfig, url: URL, signal: AbortSignal): Promise<void> {
    this.endpoint = url.toString();
    let last: McpHttpError | undefined;
    for (const version of STREAMABLE_VERSIONS) {
      try {
        await this.handshake(config, version, signal);
        return;
      } catch (error) {
        last = toMcpHttpError(error, "not_run", signal);
        this.sessionId = undefined;
        if (lacksInitialize(last)) {
          this.stateless = true;
          this.info = { protocolVersion: LATEST_VERSION };
          return;
        }
        if (!rejectsVersion(last)) throw last;
      }
    }
    if (last) throw last;
  }

  private async handshake(config: McpHttpServerConfig, version: string, signal: AbortSignal): Promise<void> {
    const params = { protocolVersion: version, capabilities: {}, clientInfo: this.environment.clientInfo };
    const { data } = initializeResultSchema.safeParse(
      await this.request(config, "initialize", params, signal, undefined, version),
    );
    if (!data || !KNOWN_VERSIONS.has(data.protocolVersion)) {
      throw new McpHttpError("protocol_error", "not_run", "Invalid MCP initialize response");
    }
    this.info = data;
    const message = { jsonrpc: "2.0", method: "notifications/initialized", params: {} };
    await discardBody(await this.send(config, message, signal, dispatchFor(message.method), data.protocolVersion));
  }

  private async openStream(config: McpHttpServerConfig, url: URL, signal: AbortSignal): Promise<void> {
    this.endpoint = url.toString();
    const response = await raceAbort(this.send(config, undefined, this.stream.signal, dispatchFor("GET")), signal, "not_run");
    const { body } = response;
    if (mediaType(response) !== EVENT_STREAM || !body) {
      await discardBody(response);
      throw new McpHttpError("protocol_error", "not_run", "MCP server did not open an event stream");
    }
    const endpoint = new Promise<string>((resolve, reject) => {
      void this.pump(body, config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES, (target) => {
        try {
          resolve(this.endpointFrom(target, url));
        } catch (error) {
          reject(toMcpHttpError(error, "not_run"));
        }
      }).then(reject);
    });
    this.endpoint = await raceAbort(endpoint, signal, "not_run");
    await this.handshake(config, LEGACY_SSE_VERSION, signal);
  }

  private endpointFrom(target: string, base: URL): string {
    const endpoint = URL.canParse(target, base.href) ? new URL(target, base) : null;
    if (endpoint?.origin !== base.origin) {
      throw new McpHttpError("cross_origin_endpoint", "not_run", "MCP event stream endpoint must be same-origin");
    }
    return this.environment.parseDestination(endpoint.toString()).toString();
  }

  /** Reads the event stream until it closes: first the endpoint, then replies. Resolves with why it closed. */
  private async pump(
    body: ReadableStream<Uint8Array>,
    maxBytes: number,
    onEndpoint: (target: string) => void,
  ): Promise<McpHttpError> {
    const { signal } = this.stream;
    const limits = { maxBytes, maxStreamBytes: Number.POSITIVE_INFINITY, certainty: "may_have_run" as const, signal };
    let cause: unknown;
    let received = 0;
    let hasEndpoint = false;
    try {
      await readSseEvents(body, limits, (event, data) => {
        if (!hasEndpoint) {
          hasEndpoint = event === "endpoint";
          if (hasEndpoint) onEndpoint(data.trim());
          return false;
        }
        const bytes = utf8ByteLength(data);
        received += bytes;
        if (received > this.environment.maxStreamBytes) return true;
        if (carriesRpcMessage(event, data)) this.deliver(data, bytes);
        return false;
      });
    } catch (error) {
      cause = error;
    }
    this.expired = true;
    const oversize = cause instanceof McpHttpError && cause.code === "response_too_large";
    const code = oversize ? "response_too_large" : "session_expired";
    const message = oversize ? "MCP response exceeded limit" : "MCP event stream closed";
    for (const { reject, dispatch } of this.pending.values()) {
      reject(new McpHttpError(code, dispatch.certainty, message, { cause }));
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

  /** A legacy server answers on its event stream; some answer the POST itself. */
  private async exchangeStreamed(
    config: McpHttpServerConfig,
    message: RpcRequest,
    signal: AbortSignal,
    dispatch: Dispatch,
    version: string,
    maxBytes: number,
  ): Promise<RpcReply | undefined> {
    const streamed = new Promise<RpcReply>((resolve, reject) => {
      this.pending.set(message.id, { maxBytes, dispatch, resolve, reject });
    });
    streamed.catch(() => undefined);
    const direct = this.postForReply(config, message, signal, dispatch, version, maxBytes);
    try {
      const settled = Promise.race([streamed, direct.then((reply) => reply ?? streamed)]);
      return await raceAbort(settled, signal, () => dispatch.certainty);
    } finally {
      this.pending.delete(message.id);
    }
  }

  private async postForReply(
    config: McpHttpServerConfig,
    message: RpcRequest,
    signal: AbortSignal,
    dispatch: Dispatch,
    version: string,
    maxBytes: number,
  ): Promise<RpcReply | undefined> {
    const response = await this.send(config, message, signal, dispatch, version);
    if (this.legacy) {
      const type = mediaType(response);
      if (type !== "application/json" && type !== EVENT_STREAM) {
        await discardBody(response);
        return undefined;
      }
    } else this.sessionId = response.headers.get("mcp-session-id") ?? this.sessionId;
    const { maxStreamBytes } = this.environment;
    return readRpcReply(response, message.id, { maxBytes, maxStreamBytes, certainty: dispatch.afterSend, signal });
  }

  /** Posts a message to the endpoint, or opens the event stream when there is none. */
  private async send(
    config: McpHttpServerConfig,
    message: (JsonObject & { method: string }) | undefined,
    signal: AbortSignal,
    dispatch: Dispatch,
    version = LEGACY_SSE_VERSION,
  ): Promise<Response> {
    const { getAuthorizationHeader, refreshAuthorization } = config;
    const method = message ? "POST" : "GET";
    const body = message && JSON.stringify(message);
    let authorization: string | undefined;
    if (getAuthorizationHeader) authorization = await authorize(getAuthorizationHeader, signal);
    for (let refreshed = false; ; refreshed = true) {
      const headers = this.headersFor(config, authorization, version, message?.method);
      signal.throwIfAborted();
      dispatch.certainty = dispatch.afterSend;
      const request = { method, body, headers, redirect: "manual", signal } as const;
      const response = await this.environment.fetchImpl(this.endpoint, request);
      if (response.ok) return response;
      await discardBody(response);
      const failure = this.statusError(response, method === "POST", dispatch.afterSend);
      if (failure.code !== "unauthorized" || refreshed || !refreshAuthorization) throw failure;
      dispatch.certainty = "not_run";
      const failed = authorization;
      authorization = await authorize(() => refreshAuthorization(failed, failure.wwwAuthenticate), signal);
      if (!authorization) throw failure;
    }
  }

  /** Reuses the headers of the last request while nothing that they are made of has changed. */
  private headersFor(
    config: McpHttpServerConfig,
    authorization: string | undefined,
    version: string,
    rpcMethod: string | undefined,
  ): HeaderRecord {
    const { sessionId, stateless } = this;
    if (rpcMethod === undefined) return buildMcpHeaders(config, authorization, { accept: EVENT_STREAM });
    const key = [config.headers, authorization, version, sessionId, stateless ? rpcMethod : undefined];
    if (this.sent.key.length === 0 || key.some((part, i) => part !== this.sent.key[i])) {
      const protocolHeaders = {
        accept: `application/json, ${EVENT_STREAM}`,
        "content-type": "application/json",
        "mcp-protocol-version": version,
        ...(stateless ? { "mcp-method": rpcMethod } : {}),
        ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
      };
      this.sent = { key, headers: buildMcpHeaders(config, authorization, protocolHeaders) };
    }
    return this.sent.headers;
  }

  private statusError({ status: statusCode, headers }: Response, isPost: boolean, certainty: McpExecutionCertainty) {
    if (statusCode >= 300 && statusCode < 400) {
      const resendable = statusCode === 307 || statusCode === 308;
      return new McpHttpError("redirect_blocked", resendable ? "not_run" : certainty, "MCP redirect blocked", { statusCode });
    }
    if (statusCode === 401) {
      const wwwAuthenticate = headers.get("www-authenticate") ?? undefined;
      return new McpHttpError("unauthorized", "not_run", "MCP server returned 401", { statusCode, wwwAuthenticate });
    }
    const hasSession = isPost && (this.legacy || this.sessionId !== undefined);
    if (hasSession && (statusCode === 404 || statusCode === 400)) {
      return new McpHttpError("session_expired", certainty, "MCP session expired", { statusCode });
    }
    const mayHaveRun = statusCode >= 500 || statusCode === 408 || statusCode === 400;
    const text = `MCP server returned ${String(statusCode)}`;
    return new McpHttpError("http_error", mayHaveRun ? certainty : "not_run", text, { statusCode });
  }
}
