import { z } from "zod";
import type { DesktopConnectorStoredAuthStore } from "./desktop-connector-auth-store";
import { connectorOperationSchema, type ConnectorOperation, type ConnectorOperationStore } from "./connector-operations";
import { CONNECTOR_OPERATIONS_STORE_KEY as KEY } from "./connector-store-keys";
export class StoredConnectorOperations implements ConnectorOperationStore {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly credentials: DesktopConnectorStoredAuthStore) {}
  private async read() {
    const value = (await this.credentials.get(KEY)).operations;
    return z.array(connectorOperationSchema).parse(value === undefined ? [] : JSON.parse(String(value)));
  }
  async list(threadId: string) { await this.pending; return (await this.read()).filter((row) => row.threadId === threadId); }
  async get(id: string) { await this.pending; return (await this.read()).find((row) => row.id === id) ?? null; }
  private update(change: (rows: ConnectorOperation[]) => boolean): Promise<boolean> {
    const task = this.pending.then(async () => {
      const rows = await this.read();
      if (!change(rows)) return false;
      await this.credentials.set(KEY, { operations: JSON.stringify(rows) });
      return true;
    });
    this.pending = task.catch(() => {});
    return task;
  }
  async create(operation: ConnectorOperation) { await this.update((rows) => { if (rows.some((row) => row.id === operation.id)) { throw new Error("Duplicate proposal."); } rows.push(operation); return true; }); }
  transition(id: string, expected: ConnectorOperation["status"], patch: Pick<ConnectorOperation, "status" | "updatedAt"> & Partial<Pick<ConnectorOperation, "result" | "message">>, expectedUpdatedAt?: string) {
    return this.update((rows) => { const index = rows.findIndex((row) => row.id === id && row.status === expected && (expectedUpdatedAt === undefined || row.updatedAt === expectedUpdatedAt)); if (index < 0) { return false; } rows[index] = connectorOperationSchema.parse({ ...rows[index], ...patch }); return true; });
  }
}
