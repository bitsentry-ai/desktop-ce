import type { JsonObject, JsonValue } from "../../shared/json";
import { isRecord } from "../../shared/values";

const SENSITIVE_KEY_TERMS = [
  "password", "secret", "token", "apikey", "authorization", "cookie",
  "credential", "privatekey", "prompt", "content", "body", "text",
  "code", "script", "command", "stdout", "stderr", "input", "output",
];
const SAFE_SCALAR_KEY_NAMES = new Set([
  "id", "type", "mode", "format", "provider", "method", "status",
  "source", "enabled", "success", "count",
]);
const SAFE_SCALAR_KEY_SUFFIXES = ["Id", "Type", "Mode", "Format", "Provider", "Method", "Status", "Source", "Enabled", "Success", "Count"];

function isSensitiveTelemetryKey(key: string): boolean {
  const normalizedKey = key.toLowerCase().replaceAll("_", "").replaceAll("-", "");
  return SENSITIVE_KEY_TERMS.some((term) => normalizedKey.includes(term));
}

function isSafeTelemetryScalarKey(key: string): boolean {
  return SAFE_SCALAR_KEY_NAMES.has(key.toLowerCase()) ||
    SAFE_SCALAR_KEY_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

/** Describes a payload for analytics without the values that can hold private data. */
export function summarizeTelemetryShape(value: unknown, prefix: "payload" | "result"): JsonObject {
  if (value === null || value === undefined) return {};
  if (Array.isArray(value)) return { [`${prefix}_kind`]: "array", [`${prefix}_count`]: value.length };
  if (!isRecord(value)) return { [`${prefix}_kind`]: typeof value };

  const summary: JsonObject = {
    [`${prefix}_kind`]: "object",
    [`${prefix}_key_count`]: Object.keys(value).length,
  };
  for (const [key, nested] of Object.entries(value)) {
    const entry = summarizeTelemetryEntry(key, nested);
    if (entry !== null) summary[`${prefix}_${entry.key}`] = entry.value;
  }
  return summary;
}

function summarizeTelemetryEntry(
  key: string,
  value: unknown,
): { key: string; value: JsonValue } | null {
  if (isSensitiveTelemetryKey(key)) return null;

  const telemetryKey = toTelemetryKey(key);
  if (typeof value === "boolean") {
    return { key: telemetryKey, value };
  }

  if (Array.isArray(value)) {
    return { key: `${telemetryKey}_count`, value: value.length };
  }

  if (!isSafeTelemetryScalarKey(key)) return null;

  if (typeof value === "number") {
    return { key: telemetryKey, value };
  }

  if (typeof value === "string") {
    return { key: telemetryKey, value: value.slice(0, 80) };
  }

  return null;
}

function toTelemetryKey(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
}
