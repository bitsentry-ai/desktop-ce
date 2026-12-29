/**
 * The recovery message for a failed connector step. A read tool reports a stable error code, and that code decides the message.
 * Errors that cross the desktop IPC boundary arrive as plain text, so those fall back to markers that name a specific cause.
 * Anything unrecognised stays generic: a precise message is only shown when the cause is certain.
 */
const KEY_BY_CODE = {
  CONNECTOR_READ_CANCELLED: "incidents.connectorRecovery.cancelled",
  DESTINATION_NOT_ALLOWED: "incidents.connectorRecovery.destinationBlocked",
  CONNECTOR_UNAVAILABLE: "incidents.connectorRecovery.unavailable",
  CREDENTIALS_REJECTED: "incidents.connectorRecovery.credentials",
  STALE_RESOURCE: "incidents.connectorRecovery.stale",
};
const GENERIC_KEY = "incidents.connectorWrites.error";

export function connectorErrorKey(error: unknown): string {
  if (error instanceof Error && error.name === "AbortError") return KEY_BY_CODE.CONNECTOR_READ_CANCELLED;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (message.includes("itop_allowed_base_urls") || message.includes("outline_allowed_api_bases")) return KEY_BY_CODE.DESTINATION_NOT_ALLOWED;
  if (message.includes("credential") || message.includes("unauthorized")) return KEY_BY_CODE.CREDENTIALS_REJECTED;
  if (message.includes("revision") || message.includes("changed") || message.includes("target instance")) return KEY_BY_CODE.STALE_RESOURCE;
  if (message.includes("unavailable") || message.includes("disabled") || message.includes("missing")) return KEY_BY_CODE.CONNECTOR_UNAVAILABLE;
  if (message.includes("close") || message.includes("closing")) return "incidents.connectorRecovery.close";
  return GENERIC_KEY;
}
