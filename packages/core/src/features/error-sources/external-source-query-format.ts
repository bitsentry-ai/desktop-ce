import type { JsonObject } from "../../shared/json";

export function unknownRecord(value: unknown): JsonObject | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  return value as JsonObject;
}

export function primitiveString(value: unknown): string | null {
  if (typeof value === "string") {
    const normalized = value.trim();
    if (normalized !== "") return normalized;
    return null;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  return null;
}

export function formatDate(value: unknown): string | null {
  const normalized = primitiveString(value);
  if (normalized === null) return null;
  const parsed = new Date(normalized);
  if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  return normalized;
}

export function toCount(value: unknown): number | null {
  const parsed = Number(value);
  if (Number.isFinite(parsed)) return parsed;
  return null;
}

export function formatOptionalPair(
  label: string,
  left: string | null,
  right: string | null,
): string | null {
  if (left !== null && right !== null) return `${label}: ${left} / ${right}`;
  if (left !== null) return `${label}: ${left}`;
  if (right !== null) return `${label}: ${right}`;
  return null;
}

export function formatReturnedLine(
  issueCount: number,
  hasMore: boolean,
  limit: number,
): string {
  let suffix = "";
  if (hasMore) {
    suffix = ` (showing first ${String(limit)}; more available)`;
  }

  return `Returned: ${String(issueCount)} issue(s)${suffix}`;
}

export function countLabel(value: number | null): string | null {
  if (value === null) return null;
  return String(value);
}

export function pushLine(lines: string[], line: string | null): void {
  if (line !== null) lines.push(line);
}
