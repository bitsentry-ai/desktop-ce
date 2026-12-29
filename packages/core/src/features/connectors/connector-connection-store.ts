import { z } from "zod";
import type { DesktopConnectorStoredAuthStore } from "./desktop-connector-auth-store";
import { describeConnectorConnection, connectorConnectionInputSchema, keepStoredCredentials, normalizeConnectorTarget, validateConnectorConnection, type ConnectorConnectionInput } from "./connector-connections";
import type { DesktopConnectorDescriptor } from "./connectors.types";
import { CONNECTOR_CONNECTIONS_STORE_KEY as STORE_KEY } from "./connector-store-keys";

const connectionsSchema = z.array(connectorConnectionInputSchema).max(100);

/** Where a host keeps connections. The revision changes on every save, so an approval notices an edit. */
export interface ConnectorConnectionStorage {
  list(): Promise<ConnectorConnectionInput[]>;
  save(input: ConnectorConnectionInput, connector?: DesktopConnectorDescriptor | null): Promise<void>;
  remove(id: string): Promise<void>;
}

const pendingWrites = new WeakMap<DesktopConnectorStoredAuthStore, Promise<void>>();

/** Uses the product's credential store, including its encryption and atomic writes. */
export class ConnectorConnectionStore implements ConnectorConnectionStorage {
  constructor(private readonly credentials: DesktopConnectorStoredAuthStore) {}

  async list(): Promise<ConnectorConnectionInput[]> {
    await pendingWrites.get(this.credentials);
    return this.read();
  }

  private async read(): Promise<ConnectorConnectionInput[]> {
    const stored = await this.credentials.get(STORE_KEY);
    if (stored.connections === undefined) return [];
    if (typeof stored.connections !== "string") throw new Error("Connection store is invalid.");
    return connectionsSchema.parse(JSON.parse(stored.connections));
  }

  private update(change: (rows: ConnectorConnectionInput[]) => ConnectorConnectionInput[]): Promise<void> {
    const operation = (pendingWrites.get(this.credentials) ?? Promise.resolve()).then(async () => {
      const rows = connectionsSchema.parse(change(await this.read()));
      await this.credentials.set(STORE_KEY, { connections: JSON.stringify(rows) });
    });
    pendingWrites.set(this.credentials, operation.catch(() => {}));
    return operation;
  }

  save(input: ConnectorConnectionInput, connector?: DesktopConnectorDescriptor | null): Promise<void> {
    // A malformed save is refused before it queues behind another write.
    connectorConnectionInputSchema.parse(input);
    return this.update((rows) => {
      const existing = rows.find((row) => row.id === input.id);
      const connection = validateConnectorConnection(keepStoredCredentials(input, existing, connector), connector);
      if (rows.some((row) => row.id !== connection.id && row.name.toLowerCase() === connection.name.toLowerCase())) {
        throw new Error("A connection with that name already exists.");
      }
      if (existing !== undefined && existing.connectorId !== connection.connectorId) {
        throw new Error("A connection cannot change its connector.");
      }
      if (existing !== undefined && normalizeConnectorTarget(describeConnectorConnection(existing, connector).target) !== normalizeConnectorTarget(describeConnectorConnection(connection, connector).target)) {
        throw new Error("Create a new named connection to change its target instance.");
      }
      // A new revision on every save lets a pending approval notice that the connection was edited.
      return [...rows.filter((row) => row.id !== connection.id), { ...connection, revision: crypto.randomUUID() }];
    });
  }

  remove(id: string): Promise<void> {
    return this.update((rows) => rows.filter((row) => row.id !== id));
  }
}
