import { useSyncExternalStore } from "react";
import type { SavedProviderConfig } from "../chat/types";
import { getProviderModelOptions } from "../chat/utils";
import {
  filterSelectableModelIds,
  isCliProvider,
  type ModelCatalogProviderKey,
} from "@bitsentry-ce/core/features/llm/modelCatalog";
import { getDesktopApi } from "../services/desktop-api";

export type DiscoveredModelCache = Readonly<Partial<Record<ModelCatalogProviderKey, readonly string[]>>>;

let snapshot: DiscoveredModelCache = {};
const listeners = new Set<() => void>();

function areModelIdsEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((modelId, index) => modelId === right[index]);
}

function subscribeToDiscoveredModels(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getDiscoveredModelsSnapshot(): DiscoveredModelCache {
  return snapshot;
}

function isMissingApiKeyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /api key is required/i.test(message);
}

/** Refreshes one provider's live models and publishes them to every incident and picker. */
export async function refreshDiscoveredModels(providerKey: ModelCatalogProviderKey, providerConfigs: Record<string, SavedProviderConfig>): Promise<void> {
  try {
    const desktopApi = getDesktopApi();
    let models: string[] | null = null;
    if (isCliProvider(providerKey)) {
      if (providerKey === "opencode") models = await desktopApi?.llm?.local?.listModels(providerKey) ?? null;
    } else {
      const config = providerConfigs[providerKey];
      models = await desktopApi?.llm?.listModels?.(providerKey, { apiKey: config?.apiKey, baseUrl: config?.baseUrl }).then((result) => result.models) ?? null;
    }
    if (models !== null) publishDiscoveredModels(providerKey, models);
  } catch (error) {
    if (!isMissingApiKeyError(error)) throw error;
  }
}

export function useDiscoveredModels(): DiscoveredModelCache {
  return useSyncExternalStore(
    subscribeToDiscoveredModels,
    getDiscoveredModelsSnapshot,
    getDiscoveredModelsSnapshot,
  );
}

export function publishDiscoveredModels(
  providerKey: ModelCatalogProviderKey,
  modelIds: readonly string[],
): void {
  const models = filterSelectableModelIds(providerKey, [...modelIds]);
  const previous = snapshot[providerKey] ?? [];
  if (areModelIdsEqual(previous, models)) return;

  snapshot = { ...snapshot, [providerKey]: models };
  listeners.forEach((listener) => { listener(); });
}

export function clearDiscoveredModels(providerKey: ModelCatalogProviderKey): void {
  if (!(providerKey in snapshot)) return;

  snapshot = Object.fromEntries(
    Object.entries(snapshot).filter(([key]) => key !== providerKey),
  );
  listeners.forEach((listener) => { listener(); });
}

export function mergeDiscoveredModelIds(
  providerKey: ModelCatalogProviderKey,
  modelIds: readonly string[],
  discoveredModels: DiscoveredModelCache = snapshot,
): string[] {
  const discovered = discoveredModels[providerKey] ?? [];
  // OpenCode lists every model it can run, so a saved model it left out is retired.
  if (providerKey === "opencode" && discovered.length > 0) return [...discovered];
  return filterSelectableModelIds(providerKey, [...modelIds, ...discovered]);
}

export function getProviderModelOptionsWithDiscovery(
  providerKey: ModelCatalogProviderKey,
  savedProviders: Record<string, SavedProviderConfig>,
  discoveredModels: DiscoveredModelCache = snapshot,
): string[] {
  return mergeDiscoveredModelIds(
    providerKey,
    getProviderModelOptions(providerKey, savedProviders),
    discoveredModels,
  );
}
