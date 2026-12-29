import type { JsonObject, JsonValue } from "../../json.types";
import type { ConnectorFieldDefinition } from "../../services";

const DEFAULT_REQUIRED_VALUE = new Map<string, JsonValue>([
  ["number", 0],
  ["boolean", false],
  ["json", {}],
  ["string_array", []],
]);

interface ParsedJsonObject {
  value: JsonObject | null;
  error: boolean;
}

export function buildFieldTemplateJson(fields: ConnectorFieldDefinition[]): string | undefined {
  const template: JsonObject = {};
  for (const field of fields) {
    let value: JsonValue | undefined;
    if (field.defaultValue !== undefined) value = field.defaultValue as JsonValue;
    else if (field.required) value = DEFAULT_REQUIRED_VALUE.get(field.type) ?? "";
    if (value !== undefined) template[field.key] = value;
  }
  return Object.keys(template).length === 0 ? undefined : JSON.stringify(template, null, 2);
}

export function parseJsonObject(raw: string | undefined): ParsedJsonObject {
  if (raw === undefined || raw.trim().length === 0) return { value: {}, error: false };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { value: null, error: true };
    return { value: parsed as JsonObject, error: false };
  } catch {
    return { value: null, error: true };
  }
}

export function hasOnlyBlankFields(fields: ConnectorFieldDefinition[], rawJson: string | undefined): boolean {
  const { value } = parseJsonObject(rawJson);
  if (value === null) return false;
  return Object.entries(value).every(([key, item]) => {
    if (item === "") return true;
    const field = fields.find((candidate) => candidate.key === key);
    if (field === undefined) return false;
    const blank = field.defaultValue ?? DEFAULT_REQUIRED_VALUE.get(field.type);
    return JSON.stringify(item) === JSON.stringify(blank);
  });
}

export function serializeJsonObject(value: JsonObject): string | undefined {
  return Object.keys(value).length === 0 ? undefined : JSON.stringify(value, null, 2);
}

export function normalizeJsonForFields(fields: ConnectorFieldDefinition[], rawJson: string | undefined): string | undefined {
  const parsed = parseJsonObject(rawJson);
  const nextValue: JsonObject = {};
  for (const field of fields) {
    if (parsed.value !== null && field.key in parsed.value) {
      nextValue[field.key] = parsed.value[field.key];
    } else if (field.defaultValue !== undefined) {
      nextValue[field.key] = field.defaultValue as JsonValue;
    }
  }
  return serializeJsonObject(nextValue);
}

export function readStructuredFieldStringValue(record: JsonObject, field: ConnectorFieldDefinition): string {
  const raw = record[field.key];
  if (field.type === "number") return typeof raw === "number" && Number.isFinite(raw) ? String(raw) : "";
  if (field.type === "boolean") return raw === true ? "true" : "false";
  if (field.type === "string_array") {
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string").join("\n") : "";
  }
  if (field.type === "json") return raw === undefined ? "" : JSON.stringify(raw, null, 2);
  return typeof raw === "string" ? raw : "";
}

export function omitRecordField(record: JsonObject, keyToRemove: string): JsonObject {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== keyToRemove));
}

type StructuredFieldUpdate = { kind: "set"; value: JsonValue } | { kind: "omit" } | { kind: "keep" };

function parseStructuredFieldUpdate(
  field: ConnectorFieldDefinition,
  nextValue: string,
): StructuredFieldUpdate {
  if (field.type === "number") {
    if (nextValue.trim().length === 0) return { kind: "omit" };
    const numeric = Number(nextValue);
    return Number.isFinite(numeric) ? { kind: "set", value: numeric } : { kind: "keep" };
  }
  if (field.type === "string_array") {
    const items = nextValue.split(/\r?\n|,/).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    return items.length === 0 ? { kind: "omit" } : { kind: "set", value: items };
  }
  if (field.type === "json") {
    if (nextValue.trim().length === 0) return { kind: "omit" };
    try {
      return { kind: "set", value: JSON.parse(nextValue) as JsonValue };
    } catch {
      return { kind: "keep" };
    }
  }
  return nextValue.length === 0 && !field.required ? { kind: "omit" } : { kind: "set", value: nextValue };
}

export function updateStructuredFieldRecord(
  record: JsonObject,
  field: ConnectorFieldDefinition,
  nextValue: string | boolean,
): JsonObject {
  if (field.type === "boolean") return { ...record, [field.key]: nextValue };
  if (typeof nextValue !== "string") return omitRecordField(record, field.key);
  const update = parseStructuredFieldUpdate(field, nextValue);
  if (update.kind === "keep") return record;
  if (update.kind === "omit") return omitRecordField(record, field.key);
  return { ...record, [field.key]: update.value };
}
