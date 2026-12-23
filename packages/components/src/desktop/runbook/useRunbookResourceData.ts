import { CE_QUERY_KEY_PREFIX } from "../../services/ceQueryKeyPrefix";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import {
  getCatalogModelIds,
  getModelDisplayName,
  modelCatalogProviderKeySchema,
  type ModelCatalogProviderKey,
} from "@bitsentry-ce/core/features/llm/modelCatalog";
import type { DesktopRpcChannel } from "@bitsentry-ce/core/features/desktop/desktop-ipc-contract";
import type {
  ErrorSourceRow,
  LLMProviderDto,
  PluginDescriptor,
  RunbookLlmProviderKey,
} from "../../services/contracts";
import type { LlmModelOption } from "./RunbookActionFieldShared";
import { useDesktopProviderConfigs, type DesktopProviderConfigMap } from "../useDesktopProviderConfigs";

type DesktopIpcInvoke = <T>(
  channel: DesktopRpcChannel,
  payload?: unknown,
) => Promise<T>;

const resourceOptions = { retry: false, staleTime: Infinity, networkMode: "always" } as const;

function providerModelIds(provider: LLMProviderDto): string[] {
  if (provider.providerKey === "typesafe") return [];
  if (provider.providerKey !== "openai_compatible") {
    return mergeProviderModels(
      provider.providerKey,
      provider.availableModels,
      provider.model,
    );
  }
  return provider.model === null ? [] : [provider.model];
}

function toLlmProviders(providers: DesktopProviderConfigMap): LLMProviderDto[] {
  const displayNames = new Map<string, string>(Object.entries({
    groq: "Groq",
    kilocode: "KiloCode",
    openai: "OpenAI",
    anthropic: "Anthropic",
    gemini: "Gemini",
    openrouter: "OpenRouter",
    claude_code: "Claude Code",
    codex: "Codex",
    opencode: "OpenCode",
    antigravity: "Antigravity",
  } satisfies Record<string, string>));
  const providerTypes = new Map<string, LLMProviderDto["providerType"]>(Object.entries({
    groq: "third_party",
    kilocode: "third_party",
    openai: "research_lab",
    anthropic: "research_lab",
    gemini: "research_lab",
    openrouter: "third_party",
    claude_code: "research_lab",
    codex: "research_lab",
    opencode: "research_lab",
    antigravity: "research_lab",
  } satisfies Record<string, LLMProviderDto["providerType"]>));

  return Object.entries(providers).map(([providerKey, config]) => {
    let model: string | null = null;
    if (config.model !== null && config.model.length > 0) {
      model = config.model;
    }
    const catalogProviderKey = modelCatalogProviderKeySchema.safeParse(providerKey).data;
    let availableModels = Array.from(new Set([...config.availableModels, config.model].filter((modelId): modelId is string => typeof modelId === "string" && modelId.length > 0)));
    if (catalogProviderKey !== undefined) {
      availableModels = mergeProviderModels(catalogProviderKey, config.availableModels, config.model);
    }

    return {
      id: providerKey,
      providerKey: catalogProviderKey ?? "openai_compatible",
      displayName: displayNames.get(providerKey) ?? providerKey,
      providerType: providerTypes.get(providerKey) ?? "third_party",
      baseUrl: config.baseUrl,
      hasApiKey: config.hasApiKey,
      isConfigured: config.hasApiKey,
      model,
      availableModels,
      isPrimary: config.isPrimary,
      isSelectable: config.isSelectable,
      lastTestedAt: null,
      testStatus: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
  });
}

export function useRunbookResourceData({
  ipcInvoke,
}: {
  ipcInvoke: DesktopIpcInvoke;
}) {
  const { data: errorSources = [], isPending: errorSourcesLoading, isLoadingError: errorSourcesFailed, refetch: refetchErrorSources } = useQuery({
    ...resourceOptions,
    queryKey: [CE_QUERY_KEY_PREFIX, "runbook-error-sources"],
    queryFn: async () => (await ipcInvoke<{ data: ErrorSourceRow[] }>("errorSources:getAll", {})).data,
  });
  const { data: pluginDescriptors = [], isPending: pluginsLoading, isLoadingError: pluginsFailed, refetch: refetchPlugins } = useQuery({
    ...resourceOptions,
    queryKey: [CE_QUERY_KEY_PREFIX, "runbook-plugins"],
    queryFn: async () => (await ipcInvoke<{ data: PluginDescriptor[] }>("plugins:list", {})).data,
  });
  const { providers } = useDesktopProviderConfigs();
  const llmProviders = useMemo(() => toLlmProviders(providers), [providers]);

  const errorSourceNameCounts = errorSources.reduce<Record<string, number>>(
    (counts, source) => {
      counts[source.name] = (counts[source.name] ?? 0) + 1;
      return counts;
    },
    {},
  );

  const errorSourceOptions = errorSources.map((source) => ({
    id: source.id,
    label: formatErrorSourceLabel(
      source,
      errorSourceNameCounts[source.name] ?? 0,
    ),
  }));

  const errorSourceLabelsById = errorSourceOptions.reduce<
    Record<string, string>
  >((labels, source) => {
    labels[source.id] = source.label;
    return labels;
  }, {});

  const validErrorSourceIds = useMemo(
    () => new Set(errorSources.map((source) => source.id)),
    [errorSources],
  );

  const selectableLlmProviders = useMemo(
    () =>
      llmProviders.filter(
        (provider) => provider.isConfigured && provider.isSelectable,
      ),
    [llmProviders],
  );

  const llmProviderLabelsByKey = useMemo(
    () =>
      llmProviders.reduce<Partial<Record<RunbookLlmProviderKey, string>>>(
        (labels, provider) => {
          if (provider.providerKey === "typesafe") return labels;
          labels[provider.providerKey] = provider.displayName;
          return labels;
        },
        {},
      ),
    [llmProviders],
  );

  const llmModelOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: LlmModelOption[] = [];

    selectableLlmProviders.forEach((provider) => {
      const providerKey = provider.providerKey;
      if (providerKey === "typesafe") return;
      const models = providerModelIds(provider);

      models.forEach((modelId) => {
        const normalized = modelId.trim();
        if (normalized.length === 0) return;
        const dedupeKey = `${provider.providerKey}:${normalized.toLowerCase()}`;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);
        options.push({
          providerKey,
          modelId: normalized,
          label: providerKey === "openai_compatible" ? normalized : getModelDisplayName(providerKey, normalized),
        });
      });
    });

    return options;
  }, [selectableLlmProviders]);

  const pluginOptions = useMemo(
    () =>
      pluginDescriptors.map((plugin) => ({
        id: plugin.id,
        label: plugin.name,
      })),
    [pluginDescriptors],
  );

  const validPluginActionIdsByPluginId = useMemo(
    () =>
      new Map(
        pluginDescriptors.map((plugin) => [
          plugin.id,
          new Set(plugin.actions.map((action) => action.id)),
        ]),
      ),
    [pluginDescriptors],
  );

  return {
    resourcesFailed: errorSourcesFailed || pluginsFailed,
    retryResources() {
      if (errorSourcesFailed) void refetchErrorSources();
      if (pluginsFailed) void refetchPlugins();
    },
    errorSourceOptions,
    errorSourceLabelsById,
    errorSourcesLoading,
    errorSourceCount: errorSources.length,
    validErrorSourceIds,
    pluginDescriptors,
    pluginOptions,
    pluginsLoading,
    validPluginActionIdsByPluginId,
    llmProviderLabelsByKey,
    llmModelOptions,
    selectableLlmProviderCount: selectableLlmProviders.length,
  };
}

function mergeProviderModels(
  providerKey: ModelCatalogProviderKey,
  availableModels: string[],
  selectedModel?: string | null,
): string[] {
  const discoveredModels = availableModels
    .map((modelId) => modelId.trim())
    .filter((modelId) => modelId.length > 0);
  // OpenCode lists every model it can run, so a saved model it left out is retired.
  if (providerKey === "opencode" && discoveredModels.length > 0) return discoveredModels;
  let baseModels = discoveredModels;
  if (baseModels.length === 0) {
    baseModels = getCatalogModelIds(providerKey);
  }

  return Array.from(
    new Set(
      [...baseModels, selectedModel ?? ""]
        .map((modelId) => modelId.trim())
        .filter((modelId) => modelId.length > 0),
    ),
  );
}

function formatErrorSourceLabel(
  source: ErrorSourceRow,
  duplicateNameCount: number,
): string {
  if (duplicateNameCount <= 1) {
    return source.name;
  }

  return `${source.name} (${source.id.slice(0, 8)})`;
}
