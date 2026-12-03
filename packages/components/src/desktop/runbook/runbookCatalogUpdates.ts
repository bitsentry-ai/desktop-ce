import type { RunbookRecord } from "../../services";

export interface RunbookCatalogUpdate {
  source?: string;
  runbook?: RunbookRecord;
}

export interface RunbookCatalogUpdateSnapshot extends RunbookCatalogUpdate {
  revision: number;
}

let snapshot: RunbookCatalogUpdateSnapshot = { revision: 0 };
const listeners = new Set<(update: RunbookCatalogUpdateSnapshot) => void>();

/** Publishes one runbook catalog change directly to installed readers. */
export function publishRunbookCatalogUpdate(update: RunbookCatalogUpdate): void {
  snapshot = { ...update, revision: snapshot.revision + 1 };
  listeners.forEach((listener) => { listener(snapshot); });
}

/** Adds a reader until the returned cleanup removes it. */
export function subscribeToRunbookCatalogUpdates(listener: (update: RunbookCatalogUpdateSnapshot) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The latest published catalog change. */
export function getRunbookCatalogUpdateSnapshot(): RunbookCatalogUpdateSnapshot {
  return snapshot;
}
