import type { RunbookRecord } from "../../services";

export interface RunbookCatalogUpdate {
  source?: string;
  runbook?: RunbookRecord;
}

const listeners = new Set<(update: RunbookCatalogUpdate) => void>();

/** Publishes one runbook catalog change directly to installed readers. */
export function publishRunbookCatalogUpdate(update: RunbookCatalogUpdate): void {
  listeners.forEach((listener) => { listener(update); });
}

/** Adds a reader until the returned cleanup removes it. */
export function subscribeToRunbookCatalogUpdates(listener: (update: RunbookCatalogUpdate) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
