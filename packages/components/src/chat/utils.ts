import {
  type ModelCatalogProviderKey,
  filterSelectableModelIds,
  getCatalogModelIds,
} from "../llm/modelCatalog";
import type { SavedProviderConfig } from "./types";

/**
 * Format duration in milliseconds to human-readable string.
 * Examples: 500 -> "0.5s", 1500 -> "1.5s", 3500 -> "3.5s", 60000 -> "60s"
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${String(Math.round(ms / 100) / 10)}s`;
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`;
  return `${String(Math.round(ms / 1000))}s`;
}

export function getProviderModelOptions(
  providerKey: ModelCatalogProviderKey,
  savedProviders: Record<string, SavedProviderConfig>,
): string[] {
  const saved = savedProviders[providerKey];
  let discoveredModels: string[] = [];
  if (Array.isArray(saved?.availableModels)) {
    discoveredModels = saved.availableModels;
  }

  // A non-empty CLI discovery result is an account capability snapshot, and a
  // non-empty OpenRouter list is the host's curated list (for example the
  // Dashboard Worker's). Do not merge stale static catalog or saved
  // selections back into either authoritative list.
  const hasCapabilitySnapshot =
    (providerKey === "codex" ||
      providerKey === "claude_code" ||
      providerKey === "openrouter") &&
    discoveredModels.length > 0;
  const merged = hasCapabilitySnapshot
    ? discoveredModels
    : [
      ...discoveredModels,
      ...getCatalogModelIds(providerKey),
      ...(saved?.model === undefined ? [] : [saved.model]),
    ];

  return filterSelectableModelIds(providerKey, merged);
}
