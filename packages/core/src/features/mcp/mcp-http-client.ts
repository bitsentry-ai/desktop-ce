import type { z } from "zod";
import type { JsonObject, JsonValue } from "../../shared/json";
import {
  McpHttpError,
  McpHttpSession,
  abortError,
  raceAbort,
  requireMcpDestination,
  startDeadline,
  toMcpHttpError,
  type McpHttpServerConfig,
  type McpHttpSessionEnvironment,
  type McpHttpSessionInfo,
} from "./mcp-http-session";

export { McpHttpError, raceAbort, requireMcpDestination, toMcpHttpError } from "./mcp-http-session";
export type { McpHttpServerConfig, McpHttpSessionInfo } from "./mcp-http-session";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_CLIENT_INFO = { name: "bitsentry-desktop", version: "1.0.0" };
const SERVER_REPLIED_CODES = new Set(["rpc_error", "http_error", "unauthorized", "protocol_error", "redirect_blocked", "response_too_large"]);
const DEFAULT_LIMITS = {
  concurrency: 4,
  maxQueueDepth: Number.POSITIVE_INFINITY,
  maxSessions: 128,
  maxStates: 512,
  idleTtlMs: Number.POSITIVE_INFINITY,
  maxSessionAgeMs: Number.POSITIVE_INFINITY,
  circuitBreakerThreshold: 3,
  circuitBreakerOpenMs: 30_000,
};

/** Per-request settings of {@link McpHttpClient}. */
export interface McpHttpRequestOptions {
  readOnly?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  /** Runs even if the circuit breaker is open (used by explicit connection tests). */
  bypassBreaker?: boolean;
}

/** Limits and replaceable parts of {@link McpHttpClient}. */
export interface McpHttpClientOptions extends Partial<typeof DEFAULT_LIMITS>, Partial<McpHttpSessionEnvironment> {
  now?: () => number;
}

interface PooledSession {
  session: McpHttpSession;
  owner: ServerState;
  createdAt: number;
  lastUsedAt: number;
  active: number;
  retired: boolean;
}
interface Opening {
  result: Promise<PooledSession>;
  waiters: number;
  controller: AbortController;
}
interface ServerState {
  active: number;
  waiters: Array<{ resolve: () => void; reject: (error: McpHttpError) => void }>;
  failures: number;
  openUntil: number;
  generation: number;
  probing: boolean;
  closed: boolean;
  checkedUrl?: string;
  preferredVersion?: string;
  preferredStateless?: boolean;
  current?: PooledSession;
  opening?: Opening;
}

const poolKeyOf = (config: McpHttpServerConfig) => config.poolKey ?? `${config.transport ?? "streamable-http"}|${config.name}|${config.url}`;
const isTransient = (e: McpHttpError) => e.code === "network_error" || e.code === "timeout" || (e.code === "http_error" && ((e.statusCode ?? 0) >= 500 || e.statusCode === 429));
const isRepeatable = (method: string, options: McpHttpRequestOptions) => method !== "tools/call" || options.readOnly === true;
const shutDownError = () => new McpHttpError("network_error", "not_run", "MCP client is shutting down");

/** Pooled MCP client for remote servers with per-server queueing and a circuit breaker. */
export class McpHttpClient {
  private readonly environment: McpHttpSessionEnvironment;
  private readonly limits: typeof DEFAULT_LIMITS;
  private readonly now: () => number;
  private readonly states = new Map<string, ServerState>();
  private readonly sessions = new Set<PooledSession>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();
  private closing: Promise<void> | undefined;

  constructor(options: McpHttpClientOptions = {}) {
    const { fetchImpl, clientInfo, parseDestination, maxStreamBytes, now, ...limits } = options;
    this.environment = {
      fetchImpl: fetchImpl ?? globalThis.fetch,
      clientInfo: clientInfo ?? DEFAULT_CLIENT_INFO,
      parseDestination: parseDestination ?? requireMcpDestination,
      maxStreamBytes: maxStreamBytes ?? Number.POSITIVE_INFINITY,
    };
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now ?? Date.now;
  }

  request(config: McpHttpServerConfig, method: string, params: JsonObject = {}, options: McpHttpRequestOptions = {}): Promise<JsonValue> {
    return this.track(this.run(config, method, params, options));
  }

  async call<T>(config: McpHttpServerConfig, method: string, params: JsonObject, schema: z.ZodType<T>, options: McpHttpRequestOptions = {}): Promise<T> {
    const parsed = schema.safeParse(await this.request(config, method, params, options));
    if (parsed.success) return parsed.data;
    throw new McpHttpError("protocol_error", method === "tools/call" ? "may_have_run" : "not_run", `Invalid MCP response for ${method}`, { cause: parsed.error });
  }

  getSessionInfo(config: McpHttpServerConfig): McpHttpSessionInfo | undefined {
    return this.states.get(poolKeyOf(config))?.current?.session.info;
  }

  /** Forgets one server, or all of them; running requests finish on their old session. */
  close(config?: McpHttpServerConfig): void {
    for (const key of config ? [poolKeyOf(config)] : [...this.states.keys()]) {
      const state = this.states.get(key);
      this.states.delete(key);
      if (state) this.closeState(state);
    }
  }

  /** Refuses new requests, stops handshakes, waits for running requests, then ends every session. */
  closeAll(): Promise<void> {
    this.closing ??= this.drain();
    return this.closing;
  }

  private async drain(): Promise<void> {
    const states = [...this.states.values()];
    for (const { waiters } of states) for (const waiter of waiters.splice(0)) waiter.reject(shutDownError());
    this.shutdown.abort();
    await Promise.allSettled([...this.inFlight, ...states.map((s) => s.opening?.result)]);
    this.close();
    await Promise.allSettled(this.inFlight);
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.inFlight.add(task);
    const forget = () => {
      this.inFlight.delete(task);
    };
    task.then(forget, forget);
    return task;
  }

  private async run(config: McpHttpServerConfig, method: string, params: JsonObject, options: McpHttpRequestOptions): Promise<JsonValue> {
    if (this.closing) throw shutDownError();
    if (options.signal?.aborted) throw abortError(options.signal, "not_run");
    const state = this.stateFor(config);
    if (state.checkedUrl !== config.url) {
      this.environment.parseDestination(config.url);
      state.checkedUrl = config.url;
    }
    if (options.bypassBreaker !== true) this.assertCircuitClosed(state, config.name);
    const { signal, stop } = startDeadline(options.timeoutMs ?? config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS, options.signal);
    try {
      if (state.active < this.limits.concurrency) state.active += 1;
      else await this.waitForSlot(state, config.name, signal);
      try {
        return await this.runThroughCircuit(state, config, method, params, options, signal);
      } finally {
        const next = state.waiters.shift();
        if (next) next.resolve();
        else state.active -= 1;
      }
    } finally {
      stop();
    }
  }

  private recordOutcomeError(state: ServerState, generation: number, bypass: boolean, failure: McpHttpError): void {
    if (state.generation !== generation) return;
    if (isTransient(failure)) {
      if (!bypass) this.recordFailure(state);
    } else if (SERVER_REPLIED_CODES.has(failure.code)) {
      state.failures = 0;
    }
  }

  private async runThroughCircuit(state: ServerState, config: McpHttpServerConfig, method: string, params: JsonObject, options: McpHttpRequestOptions, signal: AbortSignal): Promise<JsonValue> {
    const bypass = options.bypassBreaker === true;
    if (!bypass) this.assertCircuitClosed(state, config.name);
    const { generation } = state;
    const probing = !bypass && state.failures >= this.limits.circuitBreakerThreshold;
    if (probing) state.probing = true;
    try {
      const result = await this.runWithRecovery(state, config, method, params, options, signal);
      if (state.generation === generation) state.failures = 0;
      return result;
    } catch (error) {
      const failure = toMcpHttpError(error, method === "tools/call" ? "may_have_run" : "not_run", signal);
      this.recordOutcomeError(state, generation, bypass, failure);
      throw failure;
    } finally {
      if (probing) state.probing = false;
    }
  }

  private async runWithRecovery(state: ServerState, config: McpHttpServerConfig, method: string, params: JsonObject, options: McpHttpRequestOptions, signal: AbortSignal): Promise<JsonValue> {
    for (let recovered = false; ; recovered = true) {
      const pooled = this.holdCurrent(state) ?? (await this.joinOpening(state, config, signal));
      try {
        return await pooled.session.request(config, method, params, signal, options.maxResponseBytes);
      } catch (error) {
        if (pooled.session.stateless && pooled.session.expired) state.preferredStateless = false;
        const expired = error instanceof McpHttpError && error.code === "session_expired";
        const canRepeat = expired && (error.certainty === "not_run" || isRepeatable(method, options));
        if (recovered || !canRepeat || signal.aborted || this.closing) throw error;
      } finally {
        this.releaseSession(pooled);
      }
    }
  }

  private holdCurrent(state: ServerState): PooledSession | undefined {
    const { current } = state;
    if (!current) return undefined;
    if (this.isStale(current)) {
      this.retire(current);
      return undefined;
    }
    this.sessions.delete(current);
    this.sessions.add(current);
    current.active += 1;
    return current;
  }

  private async joinOpening(state: ServerState, config: McpHttpServerConfig, signal: AbortSignal): Promise<PooledSession> {
    if (this.closing) throw shutDownError();
    const opening = (state.opening ??= this.startOpening(state, config));
    opening.waiters += 1;
    try {
      const pooled = await raceAbort(opening.result, signal, "not_run");
      pooled.active += 1;
      return pooled;
    } finally {
      opening.waiters -= 1;
      if (opening.waiters === 0) {
        if (state.opening === opening) state.opening = undefined;
        opening.controller.abort();
        opening.result.then((pooled) => {
          this.releaseSession(pooled);
        }, () => undefined);
      }
    }
  }

  private releaseSession(pooled: PooledSession): void {
    pooled.active -= 1;
    pooled.lastUsedAt = this.now();
    if (pooled.session.expired || pooled.retired) this.retire(pooled);
  }

  private startOpening(state: ServerState, config: McpHttpServerConfig): Opening {
    const controller = new AbortController();
    const { signal, stop } = startDeadline(config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS, AbortSignal.any([controller.signal, this.shutdown.signal]));
    return { result: this.openSession(state, config, signal).finally(stop), waiters: 0, controller };
  }

  private async openSession(state: ServerState, config: McpHttpServerConfig, signal: AbortSignal): Promise<PooledSession> {
    this.makeRoom();
    const now = this.now();
    const session = new McpHttpSession(this.environment, config.transport);
    const pooled: PooledSession = { session, owner: state, createdAt: now, lastUsedAt: now, active: 1, retired: false };
    this.sessions.add(pooled);
    try {
      await session.open(config, signal, { version: state.preferredVersion, stateless: state.preferredStateless });
      if (state.closed) throw new McpHttpError("network_error", "not_run", "MCP connection was closed");
      state.preferredStateless = session.stateless;
      if (!session.stateless && session.info?.protocolVersion) state.preferredVersion = session.info.protocolVersion;
    } catch (error) {
      pooled.active = 0;
      this.retire(pooled);
      throw this.closing ? shutDownError() : toMcpHttpError(error, "not_run", signal);
    }
    state.current = pooled;
    return pooled;
  }

  private isStale({ session, createdAt, lastUsedAt }: PooledSession): boolean {
    const now = this.now();
    return session.expired || now - lastUsedAt >= this.limits.idleTtlMs || now - createdAt >= this.limits.maxSessionAgeMs;
  }

  private makeRoom(): void {
    for (const pooled of this.sessions) {
      if (pooled.active === 0 && this.isStale(pooled)) this.retire(pooled);
    }
    if (this.sessions.size < this.limits.maxSessions) return;
    const idle = [...this.sessions].find((pooled) => pooled.active === 0);
    if (!idle) throw new McpHttpError("backpressure", "not_run", "MCP connection pool is at capacity");
    this.retire(idle);
  }

  private retire(pooled: PooledSession): void {
    pooled.retired = true;
    if (pooled.owner.current === pooled) pooled.owner.current = undefined;
    if (pooled.active === 0 && this.sessions.delete(pooled)) void this.track(pooled.session.close());
  }

  private closeState(state: ServerState): void {
    state.closed = true;
    if (state.current) this.retire(state.current);
  }

  private stateFor(config: McpHttpServerConfig): ServerState {
    const key = poolKeyOf(config);
    const existing = this.states.get(key);
    if (existing) {
      this.states.delete(key);
      this.states.set(key, existing);
      return existing;
    }
    while (this.states.size >= this.limits.maxStates && this.evictIdleState());
    const state: ServerState = { active: 0, waiters: [], failures: 0, openUntil: 0, generation: 0, probing: false, closed: false };
    this.states.set(key, state);
    return state;
  }

  private evictIdleState(): boolean {
    for (const [key, state] of this.states) {
      if (state.active > 0 || state.opening || state.openUntil > this.now()) continue;
      this.states.delete(key);
      this.closeState(state);
      return true;
    }
    return false;
  }

  private assertCircuitClosed(state: ServerState, name: string): void {
    if (state.failures < this.limits.circuitBreakerThreshold || (state.openUntil <= this.now() && !state.probing)) return;
    throw new McpHttpError("circuit_open", "not_run", `Circuit breaker open for "${name}"`);
  }

  private recordFailure(state: ServerState): void {
    state.failures += 1;
    if (state.failures < this.limits.circuitBreakerThreshold) return;
    state.generation += 1;
    state.openUntil = this.now() + this.limits.circuitBreakerOpenMs;
    if (state.current) this.retire(state.current);
  }

  private waitForSlot(state: ServerState, name: string, signal: AbortSignal): Promise<void> {
    if (state.waiters.length >= this.limits.maxQueueDepth) {
      throw new McpHttpError("backpressure", "not_run", `Too many queued requests for "${name}"`);
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        state.waiters = state.waiters.filter((candidate) => candidate !== waiter);
        reject(abortError(signal, "not_run"));
      };
      const waiter = {
        resolve: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        reject,
      };
      signal.addEventListener("abort", onAbort, { once: true });
      state.waiters.push(waiter);
    });
  }
}
