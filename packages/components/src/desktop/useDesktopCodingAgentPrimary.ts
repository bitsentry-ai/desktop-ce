import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { JsonInputObject } from '../json.types'
import { useCallback, useRef, useState } from "react";
import { getErrorMessage } from "@bitsentry-ce/core/shared/errors";
import { useTranslation } from "@bitsentry-ce/i18n";
import {
  getDesktopApi,
  type DesktopSavedLlmProviderConfig,
} from "../services/desktop-api";
import { useToast } from "../hooks/use-toast";
import type { ProviderId as CodingAgentId } from "../settings/CodingAgentProvidersSection";
import { CODING_AGENT_PRIORITY } from "./codingAgentPriority";

const savedProvidersKey = [CE_QUERY_KEY_PREFIX, "desktop-saved-llm-providers"] as const;

export type DesktopSavedLlmProviders = Partial<
  Record<string, DesktopSavedLlmProviderConfig>
>;

function createPlaceholderSavedProvider(
  isPrimary: boolean,
): DesktopSavedLlmProviderConfig {
  return {
    hasApiKey: false,
    baseUrl: "",
    model: "",
    availableModels: [],
    isSelectable: true,
    isPrimary,
  };
}

function cloneSavedProviders(
  saved: DesktopSavedLlmProviders,
) {
  const next: DesktopSavedLlmProviders = {};
  for (const [providerKey, config] of Object.entries(saved)) {
    if (config === undefined) continue;
    next[providerKey] = {
      ...config,
      availableModels: [...config.availableModels],
    };
  }
  return next;
}

export function withPrimarySavedProvider(
  saved: DesktopSavedLlmProviders,
  providerId: string,
): DesktopSavedLlmProviders {
  const next = cloneSavedProviders(saved);
  for (const [providerKey, config] of Object.entries(next)) {
    if (config === undefined) continue;
    next[providerKey] = {
      ...config,
      isPrimary: providerKey === providerId,
    };
  }
  next[providerId] = {
    ...(next[providerId] ?? createPlaceholderSavedProvider(false)),
    isPrimary: true,
  };
  return next;
}

export function getPrimaryCodingAgentFromSavedProviders(
  saved: DesktopSavedLlmProviders,
): CodingAgentId | null {
  for (const providerKey of CODING_AGENT_PRIORITY) {
    if (saved[providerKey]?.isPrimary === true) return providerKey;
  }
  return null;
}

function requireDesktopLlmApi() {
  const desktopApi = getDesktopApi();
  if (typeof desktopApi?.llm?.getProviders !== "function") {
    throw new Error("Desktop LLM API is unavailable.");
  }

  return desktopApi.llm;
}

async function loadSavedProviders() {
  return requireDesktopLlmApi().getProviders();
}

export async function saveDesktopPrimaryCodingAgent(
  providerId: CodingAgentId,
): Promise<void> {
  const llmApi = requireDesktopLlmApi();
  if (typeof llmApi.saveProvider !== "function") {
    throw new Error("Desktop LLM saveProvider API is unavailable.");
  }

  await llmApi.saveProvider(providerId, { isPrimary: true });
}

export function useDesktopSavedLlmProviders() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: savedProvidersKey,
    queryFn: loadSavedProviders,
    staleTime: Infinity,
    retry: false,
    networkMode: "always",
  });
  const [primaryOverride, setPrimaryAgent] = useState<CodingAgentId | null | undefined>(undefined);
  let primaryAgent = primaryOverride;
  if (primaryAgent === undefined) primaryAgent = getPrimaryCodingAgentFromSavedProviders(query.data ?? {});

  const loadSavedProvidersOnce = useCallback(async (): Promise<DesktopSavedLlmProviders | null> => {
    try {
      const saved = await queryClient.fetchQuery({
        queryKey: savedProvidersKey,
        queryFn: loadSavedProviders,
        staleTime: Infinity,
        retry: false,
        networkMode: "always",
      });
      setPrimaryAgent(getPrimaryCodingAgentFromSavedProviders(saved));
      return saved;
    } catch {
      return null;
    }
  }, [queryClient]);

  const setCachedPrimaryProvider = useCallback(
    (providerId: string): DesktopSavedLlmProviders | null => {
      const cached = queryClient.getQueryData<DesktopSavedLlmProviders>(savedProvidersKey) ?? null;
      const previous = cached === null ? null : cloneSavedProviders(cached);
      const next = withPrimarySavedProvider(cached ?? {}, providerId);
      void queryClient.cancelQueries({ queryKey: savedProvidersKey });
      queryClient.setQueryData(savedProvidersKey, next);
      setPrimaryAgent(CODING_AGENT_PRIORITY.find((id) => id === providerId) ?? null);
      return previous;
    },
    [queryClient],
  );

  const restoreCachedSavedProviders = useCallback(
    (previous: DesktopSavedLlmProviders | null) => {
      if (previous === null) {
        void queryClient.resetQueries({ queryKey: savedProvidersKey });
        setPrimaryAgent(undefined);
        return;
      }
      void queryClient.cancelQueries({ queryKey: savedProvidersKey });
      const restored = cloneSavedProviders(previous);
      queryClient.setQueryData(savedProvidersKey, restored);
      setPrimaryAgent(getPrimaryCodingAgentFromSavedProviders(restored));
    },
    [queryClient],
  );

  return {
    primaryAgent,
    setPrimaryAgent,
    loadSavedProvidersOnce,
    setCachedPrimaryProvider,
    restoreCachedSavedProviders,
  };
}

type CaptureDesktopAnalyticsEvent = (
  event: string,
  properties?: JsonInputObject,
) => void;

type SetDesktopPrimaryAgentOptions = {
  onOptimisticSelection?: (id: CodingAgentId) => void;
  onSuccess?: () => void;
  onError?: (
    error: unknown,
    context: { previousPrimaryAgent: CodingAgentId | null },
  ) => void;
};

export function useDesktopPrimaryAgentSelection({
  captureDesktopAnalyticsEvent,
}: {
  captureDesktopAnalyticsEvent: CaptureDesktopAnalyticsEvent;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const {
    primaryAgent,
    setPrimaryAgent,
    loadSavedProvidersOnce,
    setCachedPrimaryProvider,
    restoreCachedSavedProviders,
  } = useDesktopSavedLlmProviders();
  const primarySelectionPendingRef = useRef(false);
  const [isPrimarySelectionPending, setIsPrimarySelectionPending] =
    useState(false);

  const beginPrimarySelection = useCallback(() => {
    if (primarySelectionPendingRef.current) return false;
    primarySelectionPendingRef.current = true;
    setIsPrimarySelectionPending(true);
    return true;
  }, []);

  const endPrimarySelection = useCallback(() => {
    primarySelectionPendingRef.current = false;
    setIsPrimarySelectionPending(false);
  }, []);

  const handleSetPrimaryAgent = useCallback(
    (
      id: CodingAgentId,
      options?: SetDesktopPrimaryAgentOptions,
    ) => {
      if (!beginPrimarySelection()) return;

      const previousPrimaryAgent = primaryAgent;
      const previousSavedProviders = setCachedPrimaryProvider(id);
      options?.onOptimisticSelection?.(id);

      void saveDesktopPrimaryCodingAgent(id)
        .then(() => {
          setCachedPrimaryProvider(id);
          captureDesktopAnalyticsEvent("desktop_coding_agent_primary_set", {
            provider: id,
          });
          options?.onSuccess?.();
        })
        .catch((error: unknown) => {
          restoreCachedSavedProviders(previousSavedProviders);
          options?.onError?.(error, { previousPrimaryAgent });
          toast({
            variant: "destructive",
            title: t("settings.appSettings.updateFailed"),
            description: getErrorMessage(
              error,
              t("settings.appSettings.failedToUpdatePrimaryAgent"),
            ),
          });
        })
        .finally(() => {
          endPrimarySelection();
        });
    },
    [
      beginPrimarySelection,
      captureDesktopAnalyticsEvent,
      endPrimarySelection,
      primaryAgent,
      restoreCachedSavedProviders,
      setCachedPrimaryProvider,
      t,
      toast,
    ],
  );

  return {
    primaryAgent,
    setPrimaryAgent,
    loadSavedProvidersOnce,
    isPrimarySelectionPending,
    beginPrimarySelection,
    endPrimarySelection,
    setCachedPrimaryProvider,
    restoreCachedSavedProviders,
    handleSetPrimaryAgent,
  };
}
