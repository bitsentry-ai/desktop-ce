import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";

import {
  getCatalogModelIds,
  getModelDisplayName,
  modelCatalogProviderKeySchema,
  type ModelCatalogProviderKey,
} from "@bitsentry-ce/core/features/llm/modelCatalog";
import type {
  DesktopRpcChannel,
  ErrorSourceRow,
  LLMProviderDto,
  PluginDescriptor,
  RunbookLlmProviderKey,
} from "../../services";
import { getDesktopApi } from "../../services/desktop-api";
import type { LlmModelOption } from "./RunbookActionFieldShared";

type DesktopIpcInvoke = <T>(
  channel: DesktopRpcChannel,
  payload?: unknown,
) => Promise<T>;

const LLM_PROVIDERS_UPDATED_EVENT = "bitsentry:llm-providers-updated";

/** A self-hosted server offers only its saved model; hosted providers merge the catalog. */
function providerModelIds(provider: LLMProviderDto): string[] {
  if (provider.providerKey !== "openai_compatible") {
    return mergeProviderModels(
      provider.providerKey,
      provider.availableModels,
      provider.model,
    );
  }
  return provider.model ? [provider.model] : [];
}

const resourceOptions = { retry: false, staleTime: Infinity, gcTime: 0, networkMode: "always" } as const;
const providerKey = ["runbook-llm-providers"] as const;

let runbookProviderUpdatesInstalled = false;

export function installRunbookProviderUpdates(client: QueryClient) {
  runbookProviderUpdatesInstalled = true;
  const refresh = () => { void client.invalidateQueries({ queryKey: providerKey }); };
  window.addEventListener(LLM_PROVIDERS_UPDATED_EVENT, refresh);
  return () => {
    runbookProviderUpdatesInstalled = false;
    window.removeEventListener(LLM_PROVIDERS_UPDATED_EVENT, refresh);
  };
}

async function loadLlmProviders(): Promise<LLMProviderDto[]> {
  const desktopApi = getDesktopApi();
  if (desktopApi?.llm === undefined) {
    throw new Error("Desktop API bridge unavailable");
  }

  const providers = await desktopApi.llm.getProviders();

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
    cursor: "Cursor",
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
    cursor: "research_lab",
  } satisfies Record<string, LLMProviderDto["providerType"]>));

  return Object.entries(providers).map(([providerKey, config]) => {
    let model: string | null = null;
    if (config.model.length > 0) {
      model = config.model;
    }
    const catalogProviderKey = modelCatalogProviderKeySchema.safeParse(providerKey).data;
    let availableModels = config.model.length > 0 ? [config.model] : [];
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
  if (!runbookProviderUpdatesInstalled) throw new Error("installRunbookProviderUpdates(queryClient) must run at app startup before useRunbookResourceData renders");
  const id = useId();
  const [source, setSource] = useState({ ipcInvoke, version: 0 });
  if (source.ipcInvoke !== ipcInvoke) setSource({ ipcInvoke, version: source.version + 1 });
  const { data: errorSources = [], isPending: errorSourcesLoading } = useQuery({
    ...resourceOptions,
    queryKey: ["runbook-error-sources", id, source.version],
    queryFn: () => ipcInvoke<{ data: ErrorSourceRow[] }>("errorSources:getAll", {}).then(
      (result) => result.data,
      (error: unknown) => { console.error("Failed to load external sources:", error); return []; },
    ),
  });
  const { data: pluginDescriptors = [], isPending: pluginsLoading } = useQuery({
    ...resourceOptions,
    queryKey: ["runbook-plugins", id, source.version],
    queryFn: () => ipcInvoke<{ data: PluginDescriptor[] }>("plugins:list", {}).then(
      (result) => result.data,
      (error: unknown) => { console.error("Failed to load plugins:", error); return []; },
    ),
  });
  const { data: llmProviders = [] } = useQuery({
    ...resourceOptions,
    queryKey: [...providerKey, id],
    queryFn: () => loadLlmProviders().catch((error: unknown) => {
      console.error("Failed to load LLM providers:", error);
      return [];
    }),
  });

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
      const models = providerModelIds(provider);

      models.forEach((modelId) => {
        const normalized = modelId.trim();
        if (normalized.length === 0) return;
        const dedupeKey = `${provider.providerKey}:${normalized.toLowerCase()}`;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);
        options.push({
          providerKey: provider.providerKey,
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
