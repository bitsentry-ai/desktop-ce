/** Records BitSentry keeps in the connector credential store next to connector credentials. */
export const CONNECTOR_CONNECTIONS_STORE_KEY = "bitsentry.integration-connections.v1";
export const CONNECTOR_OPERATIONS_STORE_KEY = "bitsentry.integration-operations.v1";

const INTERNAL_STORE_KEY_PREFIX = "bitsentry.integration-";

/** Internal records must never be reachable through the connector credential handlers. */
export function isInternalStoredAuthKey(id: string): boolean {
  return id.trim().startsWith(INTERNAL_STORE_KEY_PREFIX);
}
