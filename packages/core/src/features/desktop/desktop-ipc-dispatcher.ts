import type { JsonObject, JsonValue } from "../../shared/json"
import { getErrorMessage } from "../../shared/errors";
import { isRecord } from "../../shared/values"
import { ZodError } from "zod";
import {
  DESKTOP_RPC_CHANNELS,
  type DesktopRpcChannel,
} from "./desktop-ipc-contract";
import { summarizeTelemetryShape } from "./summarizeTelemetryShape";

export interface DesktopIpcError {
  code: string;
  message: string;
  field?: string;
}

export type DesktopIpcResult = JsonValue | object | undefined

export type DesktopIpcHandler = (payload: unknown) => Promise<DesktopIpcResult> | Promise<void>;

type RateLimitBucket = { windowStart: number; count: number };
type CoreError = Error & { code: string; field?: string };

interface DesktopIpcLogger {
  warn: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

interface DesktopIpcDispatcherOptions {
  logger: DesktopIpcLogger;
  captureException: (error: unknown, context: JsonObject) => void;
  validatePayload: (channel: DesktopRpcChannel, payload: unknown) => object;
}

export class DesktopIpcDispatchError
  extends Error
  implements DesktopIpcError
{
  readonly code: string;
  readonly field?: string;

  constructor({ code, message, field }: DesktopIpcError) {
    super(message);
    this.name = "IpcDispatchError";
    this.code = code;
    this.field = field;
  }
}

export class DesktopIpcDispatcher {
  private handlers = new Map<string, DesktopIpcHandler>();
  private readonly rateWindowMs = 60_000;
  private readonly maxRequestsPerWindow = 240;
  private readonly rateTracker = new Map<string, RateLimitBucket>();

  constructor(private readonly options: DesktopIpcDispatcherOptions) {}

  register(channel: string, handler: DesktopIpcHandler): void {
    if (this.handlers.has(channel)) {
      this.options.logger.warn(`[ipc] Overwriting handler for channel: ${channel}`);
    }
    this.handlers.set(channel, handler);
  }

  registerAll(handlers: Record<string, DesktopIpcHandler>): void {
    const entries = Object.entries(handlers);
    for (const [channel, handler] of entries) {
      this.register(channel, handler);
    }
    this.options.logger.info(`[ipc] Registered ${entries.length} handlers (${this.handlers.size} total)`);
  }

  async dispatch(channel: string, payload: unknown): Promise<DesktopIpcResult> {
    if (!isDesktopRpcChannel(channel)) {
      throw new DesktopIpcDispatchError({
        code: "forbidden",
        message: `Blocked RPC channel: ${channel}`,
      });
    }

    this.assertRateLimit(channel);
    const handler = this.handlers.get(channel);

    if (handler === undefined) {
      throw new DesktopIpcDispatchError({
        code: "not_found",
        message: `No handler registered for channel: ${channel}`,
      });
    }

    try {
      const validatedPayload = this.options.validatePayload(channel, payload);
      const result = await handler(validatedPayload);
      return result as DesktopIpcResult;
    } catch (error: unknown) {
      throw this.normalizeDispatchError(error, channel, payload);
    }
  }

  getRegisteredChannels(): string[] {
    return Array.from(this.handlers.keys());
  }

  private assertRateLimit(channel: string): void {
    const now = Date.now();
    const bucket = this.rateTracker.get(channel);
    if (bucket === undefined || now - bucket.windowStart >= this.rateWindowMs) {
      this.rateTracker.set(channel, { windowStart: now, count: 1 });
      return;
    }

    bucket.count += 1;
    if (bucket.count > this.maxRequestsPerWindow) {
      throw new DesktopIpcDispatchError({
        code: "rate_limited",
        message: `Too many requests for channel: ${channel}`,
      });
    }
  }

  private normalizeDispatchError(
    error: unknown,
    channel: string,
    payload: unknown,
  ): Error {
    const knownError = normalizeKnownDispatchError(error);
    if (knownError !== null) {
      return knownError;
    }

    this.options.logger.error(`[ipc] Unhandled error on channel ${channel}:`, error);
    this.options.captureException(error, {
      channel,
      ...summarizeTelemetryShape(payload, "payload"),
    });

    return new DesktopIpcDispatchError({
      code: "internal_error",
      message: getErrorMessage(error),
    });
  }
}

function normalizeKnownDispatchError(error: unknown): Error | null {
  if (error instanceof ZodError) {
    return createValidationError(error);
  }

  if (error instanceof DesktopIpcDispatchError) {
    return error;
  }

  if (isIpcError(error)) {
    return new DesktopIpcDispatchError(error);
  }

  if (isCoreError(error)) {
    return new DesktopIpcDispatchError({
      code: error.code.toLowerCase(),
      message: error.message,
      field: error.field,
    });
  }

  return null;
}

function createValidationError(error: ZodError): DesktopIpcDispatchError {
  return new DesktopIpcDispatchError({
    code: "validation_error",
    message: getErrorMessage(error),
    field: error.issues[0]?.path?.join("."),
  });
}

function isDesktopRpcChannel(channel: string): channel is DesktopRpcChannel {
  return (DESKTOP_RPC_CHANNELS as readonly string[]).includes(channel);
}

function isIpcError(error: unknown): error is DesktopIpcError {
  if (!isRecord(error)) return false;

  return typeof error.code === "string" && typeof error.message === "string";
}

function isCoreError(error: unknown): error is CoreError {
  if (!(error instanceof Error)) return false;
  if (!isRecord(error)) return false;

  return typeof error.code === "string";
}
