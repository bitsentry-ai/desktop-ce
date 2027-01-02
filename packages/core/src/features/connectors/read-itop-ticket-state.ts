import type { JsonObject } from "../../shared/json";
/** The attributes in an iTop `core/get` payload, or undefined when it does not identify exactly one object. */
export function readItopTicketFields(payload: unknown): JsonObject | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const objects = (payload as { objects?: unknown }).objects;
  if (typeof objects !== "object" || objects === null) return undefined;
  const entries = Object.values(objects);
  if (entries.length !== 1) return undefined;
  const fields = (entries[0] as { fields?: unknown } | null)?.fields;
  return typeof fields === "object" && fields !== null ? fields as JsonObject : undefined;
}

/**
 * Reads a ticket's state from an iTop `core/get` payload for one object.
 * Returns undefined when the payload does not identify exactly one object with a non-empty state.
 */
export function readItopTicketState(payload: unknown, statusField: string): string | undefined {
  const state = readItopTicketFields(payload)?.[statusField];
  return typeof state === "string" && state !== "" ? state : undefined;
}
