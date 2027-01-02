/** Records BitSentry keeps in the connector credential store next to connector credentials. */
export const CONNECTOR_CONNECTIONS_STORE_KEY = "bitsentry.integration-connections.v1";
export const CONNECTOR_OPERATIONS_STORE_KEY = "bitsentry.integration-operations.v1";
export const MCP_STORE_KEY_PREFIX = "bitsentry.mcp-";

const INTERNAL_STORE_KEY_PREFIXES = ["bitsentry.integration-", MCP_STORE_KEY_PREFIX] as const;

/** Internal records must never be reachable through the connector credential handlers. */
export function isInternalStoredAuthKey(id: string): boolean {
  const normalized = id.trim();
  return INTERNAL_STORE_KEY_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}
