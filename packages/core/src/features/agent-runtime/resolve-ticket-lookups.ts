import { isJsonObject, type JsonObject, type JsonValue } from "../../shared/json";
import { runConnectorTool } from "./connector-tools";
import type { HostToolContext } from "./host-tools";
import type { ToolResult } from "./types";

/** The class each stock iTop ticket external key points to. Other keys are left for iTop to resolve. */
const LOOKUP_CLASSES = new Map([
  ["org_id", "Organization"], ["caller_id", "Person"], ["agent_id", "Person"], ["team_id", "Team"],
  ["service_id", "Service"], ["servicesubcategory_id", "ServiceSubcategory"],
]);
const MAX_CANDIDATES = 5;
export const attributeName = /^[A-Za-z]\w*$/;

type Lookup = Array<[string, string | number]>;
type Match = { id: number; fields: JsonObject };
type Connectors = Parameters<typeof runConnectorTool>[1];

function lookupOf(value: JsonValue): Lookup | undefined {
  if (!isJsonObject(value)) return undefined;
  const criteria: Lookup = [];
  for (const [key, criterion] of Object.entries(value)) {
    if (!attributeName.test(key) || (typeof criterion !== "string" && typeof criterion !== "number")) return undefined;
    criteria.push([key, criterion]);
  }
  return criteria.length === 0 ? undefined : criteria;
}

export function oqlString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function oqlCondition([key, value]: [string, string | number], partial: boolean): string {
  if (typeof value === "number") return `${key} = ${String(value)}`;
  if (!partial) return `${key} = ${oqlString(value)}`;
  const pattern = `%${value}%`;
  return `${key} LIKE ${oqlString(pattern)}`;
}

/** The records a lookup matches, or undefined when they could not be read, so iTop resolves the lookup itself. */
async function matches(context: HostToolContext, connectors: Connectors, connectionId: string, className: string, lookup: Lookup, partial: boolean): Promise<Match[] | undefined> {
  const query = `SELECT ${className} WHERE ${lookup.map((criterion) => oqlCondition(criterion, partial)).join(" AND ")}`;
  const read = await runConnectorTool(context.connectorConnections, connectors, {
    connectionId, actionId: "list_objects",
    input: { class: className, query, outputFields: [...lookup.map(([key]) => key), "friendlyname"].join(","), limit: MAX_CANDIDATES + 1, page: 1 },
  }, "read", { capture: false });
  if (read.output === undefined) return undefined;
  try {
    const result: unknown = JSON.parse(read.output);
    if (!isJsonObject(result) || result.truncated !== false || typeof result.content !== "string") return undefined;
    const data: unknown = JSON.parse(result.content);
    if (!isJsonObject(data)) return undefined;
    if (data.objects === null || data.objects === undefined) return [];
    if (!isJsonObject(data.objects)) return undefined;
    return Object.values(data.objects).flatMap((row) => {
      if (!isJsonObject(row) || !isJsonObject(row.fields)) return [];
      const id = Number(row.key);
      return Number.isSafeInteger(id) && id > 0 ? [{ id, fields: row.fields }] : [];
    });
  } catch {
    return undefined;
  }
}

function nameOf(match: Match): string {
  const { friendlyname, ...rest } = match.fields;
  return typeof friendlyname === "string" && friendlyname !== "" ? friendlyname : Object.values(rest).join(" ");
}

function described(lookup: Lookup): string {
  return lookup.map(([key, value]) => `${key} "${String(value)}"`).join(", ");
}

function unresolved(field: string, className: string, lookup: Lookup, found: Match[]): ToolResult {
  const candidates = found.slice(0, MAX_CANDIDATES).map((match) => ({ field, id: match.id, name: nameOf(match) }));
  const refusal = (message: string): ToolResult => ({ error: JSON.stringify({ code: "CLARIFICATION_REQUIRED", message, fields: [field], candidates }) });
  if (found.length === 0) {
    return refusal(`No iTop ${className} matches ${described(lookup)}. Ask the engineer for the exact name. For a person, put the given name in first_name and the family name in name. No proposal was created.`);
  }
  const listed = found.length > MAX_CANDIDATES ? `; the first ${String(MAX_CANDIDATES)} are listed` : "";
  return refusal(`More than one iTop ${className} matches ${described(lookup)}${listed}. Show the engineer these names and IDs and ask which one, then use its numeric ID. No proposal was created.`);
}

/**
 * Checks each lookup on a stock external key, such as org_id {"name":"digima"}, before a write is proposed. iTop applies a
 * lookup only when it matches exactly one record. An exact match stays as written. A lookup that matches nothing exactly
 * but exactly one record by part of its text becomes that record's own values. Several or no matches ask the engineer,
 * with names, and nothing is proposed.
 */
export async function resolveTicketLookups(context: HostToolContext, connectors: Connectors, connectionId: string, fields: JsonObject): Promise<{ fields: JsonObject } | { refusal: ToolResult }> {
  const resolved: JsonObject = { ...fields };
  for (const [field, value] of Object.entries(fields)) {
    const className = LOOKUP_CLASSES.get(field);
    const lookup = lookupOf(value);
    if (className === undefined || lookup === undefined) continue;
    const exact = await matches(context, connectors, connectionId, className, lookup, false);
    if (exact === undefined || exact.length === 1) continue;
    if (exact.length > 1) return { refusal: unresolved(field, className, lookup, exact) };
    const partial = await matches(context, connectors, connectionId, className, lookup, true);
    if (partial === undefined) continue;
    const [only] = partial;
    if (partial.length !== 1 || only === undefined) return { refusal: unresolved(field, className, lookup, partial) };
    resolved[field] = Object.fromEntries(lookup.map(([key, criterion]) => {
      const actual = only.fields[key];
      return [key, typeof actual === "string" || typeof actual === "number" ? actual : criterion];
    }));
  }
  return { fields: resolved };
}
