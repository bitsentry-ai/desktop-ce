export type DesktopConnectorStoredAuthValue =
  | string
  | number
  | boolean
  | null
  | DesktopConnectorStoredAuthValue[]
  | { [key: string]: DesktopConnectorStoredAuthValue };

export type DesktopConnectorStoredAuthRecord = Record<
  string,
  DesktopConnectorStoredAuthValue
>;

export interface DesktopConnectorStoredAuthStore {
  get(connectorId: string): Promise<DesktopConnectorStoredAuthRecord>;
  set(
    connectorId: string,
    values: DesktopConnectorStoredAuthRecord,
  ): Promise<DesktopConnectorStoredAuthRecord>;
  clear(connectorId: string): Promise<void>;
}

export const NOOP_DESKTOP_CONNECTOR_STORED_AUTH_STORE: DesktopConnectorStoredAuthStore = {
  get(): Promise<DesktopConnectorStoredAuthRecord> {
    return Promise.resolve({});
  },
  set(
    _connectorId: string,
    values: DesktopConnectorStoredAuthRecord,
  ): Promise<DesktopConnectorStoredAuthRecord> {
    return Promise.resolve(values);
  },
  clear(): Promise<void> {
    return Promise.resolve();
  },
};
