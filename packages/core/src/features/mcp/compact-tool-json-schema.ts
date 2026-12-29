import type { JsonObject, JsonValue } from "../../shared/json";
import { isRecord } from "../../shared/values";
import { canonicalizeJson } from "./canonicalize-json";

const MAX_NODES = 2_000;
const MAX_DEPTH = 32;
const MAX_DESCRIPTION_CHARS = 1_024;
const SPACE = 32;
const DROPPED = new Set(
  "$schema $id $comment $anchor $dynamicAnchor $vocabulary $defs definitions examples const anyOf oneOf allOf".split(" "),
);
const BOUNDS = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);
const compacted = new WeakMap<JsonObject, JsonObject>();

/** A finished `$ref` target: reusable where it is not deeper and its nodes still fit in the budget. */
interface CompactedRef {
  node: JsonObject;
  cost: number;
  depth: number;
}

interface Context {
  root: JsonObject;
  activeRefs: Set<string>;
  refs: Map<string, CompactedRef>;
  nodesLeft: number;
  /** How often a cycle, the depth or the budget cut something; a target that was cut is not reused. */
  cuts: number;
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return isRecord(value);
}

/** Sets an own property, also for a name that a plain assignment would send to the object prototype. */
function setOwn(target: JsonObject, key: string, value: JsonValue): void {
  if (key in target) Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  else target[key] = value;
}

function unique<T extends JsonValue>(values: readonly T[]): T[] {
  if (values.length < 2) return [...values];
  if (values.every((value) => typeof value === "string")) return [...new Set(values)];
  return [...new Map(values.map((value) => [canonicalizeJson(value), value])).values()];
}

function typeOfConstant(value: JsonValue): string | undefined {
  if (value === null) return "null";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value === "object" ? undefined : typeof value;
}

function stringEnum({ enum: values }: JsonObject): string[] | null {
  if (!Array.isArray(values) || values.length === 0) return null;
  return values.every((value) => typeof value === "string") ? values : null;
}

function mergeSchemas(base: JsonObject, override: JsonObject): JsonObject {
  const merged: JsonObject = { ...base, ...override };
  if (isObject(base.properties) && isObject(override.properties)) {
    merged.properties = { ...base.properties, ...override.properties };
  }
  if (Array.isArray(base.required) && Array.isArray(override.required)) {
    merged.required = unique([...base.required, ...override.required]);
  }
  return merged;
}

function hasTidySpaces(text: string): boolean {
  let previous = SPACE;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 126 || code < SPACE || (code === SPACE && previous === SPACE)) return false;
    previous = code;
  }
  return previous !== SPACE;
}

function compactDescription(text: JsonValue): JsonValue | undefined {
  if (typeof text !== "string") return text;
  const description = hasTidySpaces(text) ? text : text.trim().replace(/\s+/g, " ");
  if (description.length <= MAX_DESCRIPTION_CHARS) return description || undefined;
  return `${description.slice(0, MAX_DESCRIPTION_CHARS - 3)}...`;
}

function hasDisjointTags(branches: readonly JsonObject[], key: string): boolean {
  const seen = new Set<string>();
  return branches.every((branch) => {
    const property = isObject(branch.properties) ? branch.properties[key] : undefined;
    const tags = isObject(property) ? stringEnum(property) : null;
    if (tags === null || tags.some((tag) => seen.has(tag))) return false;
    for (const tag of tags) seen.add(tag);
    return true;
  });
}

function mergeProperty(existing: JsonValue | undefined, added: JsonObject, isTag: boolean): JsonObject {
  if (!isObject(existing)) return added;
  if (isTag) {
    const tags = [...(stringEnum(existing) ?? []), ...(stringEnum(added) ?? [])];
    return { type: "string", enum: [...new Set(tags)].sort() };
  }
  return canonicalizeJson(existing) === canonicalizeJson(added) ? existing : { anyOf: [existing, added] };
}

function mergeTaggedBranches(branches: readonly JsonObject[], tagKey: string): JsonObject {
  const properties = new Map<string, JsonObject>();
  for (const branch of branches) {
    if (!isObject(branch.properties)) continue;
    for (const [key, value] of Object.entries(branch.properties)) {
      if (isObject(value)) properties.set(key, mergeProperty(properties.get(key), value, key === tagKey));
    }
  }
  const [first] = branches;
  const required = (Array.isArray(first.required) ? first.required : []).filter((key) =>
    branches.every((branch) => Array.isArray(branch.required) && branch.required.includes(key)),
  );
  const merged: JsonObject = { type: "object", properties: Object.fromEntries(properties) };
  if (required.length > 0) merged.required = required;
  const isClosed = (branch: JsonObject) => branch.additionalProperties === false && branch.patternProperties === undefined;
  if (branches.every(isClosed)) merged.additionalProperties = false;
  return merged;
}

function isOpenMap({ type, additionalProperties, properties }: JsonObject): boolean {
  if (type !== "object" || !isObject(additionalProperties)) return false;
  return !isObject(properties) || Object.keys(properties).length === 0;
}

function isKeyValueList({ type, items }: JsonObject): boolean {
  if (type !== "array" || !isObject(items) || !isObject(items.properties)) return false;
  const keys = Object.keys(items.properties);
  return keys.length <= 3 && keys.includes("value") && (keys.includes("key") || keys.includes("name"));
}

function foldEnums(branches: readonly JsonObject[]): JsonObject | null {
  const values: JsonValue[] = [];
  for (const branch of branches) {
    const isPlainEnum = Object.keys(branch).every((key) => key === "enum" || key === "type");
    if (!isPlainEnum || !Array.isArray(branch.enum) || branch.type !== branches[0].type) return null;
    values.push(...branch.enum);
  }
  return { ...branches[0], enum: unique(values) };
}

function foldNullable(branches: readonly JsonObject[]): JsonObject | null {
  if (branches.length !== 2) return null;
  const isNull = (branch: JsonObject) => branch.type === "null" && Object.keys(branch).length === 1;
  const value = branches.find((branch) => !isNull(branch));
  if (!value || !branches.some(isNull) || typeof value.type !== "string" || value.enum !== undefined) return null;
  return { ...value, type: [value.type, "null"] };
}

function mergeBranches(branches: readonly JsonObject[]): JsonObject {
  if (branches.length <= 1) return branches[0] ?? {};
  const folded = foldEnums(branches) ?? foldNullable(branches);
  if (folded) return folded;
  const [first] = branches;
  const candidates = isObject(first.properties) ? Object.keys(first.properties) : [];
  const tagKey = candidates.find((key) => hasDisjointTags(branches, key));
  return tagKey === undefined ? { anyOf: [...branches] } : mergeTaggedBranches(branches, tagKey);
}

function compactUnion(raw: readonly JsonValue[], context: Context, depth: number): JsonObject {
  const flat = compactList(raw, context, depth).flatMap((node) => {
    const isNestedUnion = Array.isArray(node.anyOf) && Object.keys(node).length === 1;
    return isNestedUnion && Array.isArray(node.anyOf) ? node.anyOf.filter(isObject) : [node];
  });
  const hasOpenMap = flat.some(isOpenMap);
  const useful = flat.filter(
    (branch) => branch.contentMediaType !== "application/json" && !(hasOpenMap && isKeyValueList(branch)),
  );
  return mergeBranches(unique(useful));
}

function isPlainObjectSchema(schema: JsonObject): boolean {
  return Object.keys(schema).every(
    (key) => key === "properties" || key === "required" || (key === "type" && schema.type === "object"),
  );
}

function compactAllOf(raw: readonly JsonValue[], node: JsonObject, context: Context, depth: number): JsonObject {
  const parts = unique(compactList(raw, context, depth));
  if (parts.length > 1 && !parts.every(isPlainObjectSchema)) return { ...node, allOf: parts };
  return mergeSchemas(parts.reduce(mergeSchemas, {}), node);
}

function resolvePointer(root: JsonObject, pointer: string): JsonObject | null {
  if (!pointer.startsWith("#/")) return null;
  let current: JsonValue = root;
  for (const segment of pointer.slice(2).split("/")) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isObject(current) || !Object.hasOwn(current, key)) return null;
    current = current[key];
  }
  return isObject(current) ? current : null;
}

function compactRef(raw: JsonObject, ref: string, context: Context, depth: number, name?: string): JsonObject {
  const target = compactTarget(ref, context, depth, name);
  const siblings = { ...raw };
  delete siblings.$ref;
  if (Object.keys(siblings).length === 0) return target ?? { type: "object" };
  const own = compactNode(siblings, context, depth, name);
  return target ? mergeSchemas(target, own) : own;
}

function compactTarget(ref: string, context: Context, depth: number, name = ""): JsonObject | null {
  const { activeRefs, refs, cuts, nodesLeft } = context;
  const key = `${name}\0${ref}`;
  const known = refs.get(key);
  if (known && depth <= known.depth && known.cost <= nodesLeft) {
    context.nodesLeft -= known.cost;
    return known.node;
  }
  const target = activeRefs.has(ref) ? null : resolvePointer(context.root, ref);
  if (target === null) {
    context.cuts += 1;
    return null;
  }
  activeRefs.add(ref);
  const node = compactNode(target, context, depth, name);
  activeRefs.delete(ref);
  if (context.cuts === cuts && depth > 0) refs.set(key, { node, depth, cost: nodesLeft - context.nodesLeft });
  return node;
}

function compactList(raw: readonly JsonValue[], context: Context, depth: number): JsonObject[] {
  return raw.filter(isObject).map((item) => compactNode(item, context, depth + 1));
}

function compactMap(raw: JsonObject, context: Context, depth: number): JsonObject {
  const map: JsonObject = {};
  for (const name in raw) {
    const child = raw[name];
    setOwn(map, name, isObject(child) ? compactNode(child, context, depth + 1, name) : child);
  }
  return map;
}

function keepScalar(key: string, value: JsonValue): JsonValue | undefined {
  if (DROPPED.has(key) || (key === "additionalProperties" && value === true)) return undefined;
  const isUnbounded = value === Number.MIN_SAFE_INTEGER || value === Number.MAX_SAFE_INTEGER;
  return isUnbounded && BOUNDS.has(key) ? undefined : value;
}

function isRedundantTitle(value: JsonValue, name = ""): boolean {
  const title = typeof value === "string" ? value.trim().toLowerCase() : undefined;
  return title === "" || title === name.toLowerCase();
}

/** The value that stays for one keyword; undefined drops the keyword. */
function compactKeyword(key: string, value: JsonValue, context: Context, depth: number, name?: string) {
  switch (key) {
    case "description":
      return compactDescription(value);
    case "title":
      return depth === 0 || isRedundantTitle(value, name) ? undefined : value;
    case "enum":
      return Array.isArray(value) ? unique(value) : value;
    case "type":
      return Array.isArray(value) && value.length === 1 ? value[0] : value;
    case "properties":
    case "patternProperties":
      return isObject(value) ? compactMap(value, context, depth) : value;
    case "items":
    case "additionalProperties":
    case "not":
      return isObject(value) ? compactNode(value, context, depth + 1) : keepScalar(key, value);
    case "prefixItems":
      return Array.isArray(value) ? compactList(value, context, depth) : value;
    default:
      return keepScalar(key, value);
  }
}

function compactNode(raw: JsonObject, context: Context, depth: number, name?: string): JsonObject {
  if (context.nodesLeft <= 0 || depth > MAX_DEPTH) {
    context.cuts += 1;
    return {};
  }
  context.nodesLeft -= 1;
  if (typeof raw.$ref === "string") return compactRef(raw, raw.$ref, context, depth, name);
  let node: JsonObject = {};
  for (const key in raw) {
    const value = compactKeyword(key, raw[key], context, depth, name);
    if (value !== undefined) setOwn(node, key, value);
  }
  if (Object.hasOwn(raw, "const")) {
    node.enum = [raw.const];
    const type = typeOfConstant(raw.const);
    if (node.type === undefined && type !== undefined) node.type = type;
  }
  for (const union of [raw.anyOf, raw.oneOf]) {
    if (Array.isArray(union)) node = mergeSchemas(compactUnion(union, context, depth), node);
  }
  return Array.isArray(raw.allOf) ? compactAllOf(raw.allOf, node, context, depth) : node;
}

/** Shrinks a tool input schema for a model prompt without losing any accepted value. Do not change the result. */
export function compactToolJsonSchema(schema: JsonObject): JsonObject {
  const cached = compacted.get(schema);
  if (cached) return cached;
  const context = { root: schema, activeRefs: new Set<string>(), refs: new Map(), nodesLeft: MAX_NODES, cuts: 0 };
  const result = compactNode(schema, context, 0);
  compacted.set(schema, result);
  compacted.set(result, result);
  return result;
}
