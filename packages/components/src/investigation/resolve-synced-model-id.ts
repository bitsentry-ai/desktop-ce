import type { ModelCatalogProviderKey } from "@bitsentry-ce/core/features/llm/modelCatalog";

export function resolveSyncedModelId(
  selectedProviderKey: ModelCatalogProviderKey | null,
  nextProviderKey: ModelCatalogProviderKey,
  selectedModelId: string,
  preferredModel: string | undefined,
  modelOptions: readonly string[],
): string {
  if (selectedProviderKey === nextProviderKey && selectedModelId.length > 0) {
    return selectedModelId;
  }

  if (
    preferredModel !== undefined &&
    preferredModel.length > 0 &&
    modelOptions.includes(preferredModel)
  ) {
    return preferredModel;
  }

  return modelOptions[0] ?? "";
}
