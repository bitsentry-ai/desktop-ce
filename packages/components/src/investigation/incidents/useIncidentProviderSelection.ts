import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
  type ModelCatalogEntry,
  type ModelCatalogProviderKey,
  getModelCapability,
} from "@bitsentry-ce/core/features/llm/modelCatalog";
import {
  type DiscoveredModelCache,
  getProviderModelOptionsWithDiscovery,
  useDiscoveredModels,
} from "../../llm/modelDiscovery";
import type { AccessLevel, SavedProviderConfig } from "../../chat/types";
import { getDesktopApi } from "../../services/desktop-api";
import { resolveSyncedModelId } from "../provider-selection";
import {
  listConfiguredProviderKeys,
  normalizeProviderConfigs,
} from "./incidentAgentRequest";
import { captureIncidentException, hasDesktopLlmApi } from "./incidentDesktopApi";
import { LLM_PROVIDERS_UPDATED_EVENT, loadProviderLocks } from "./incidentStorage";

function syncProviderSelectionState(
  configuredProviderKeys: ModelCatalogProviderKey[],
  providerConfigs: Record<string, SavedProviderConfig>,
  discoveredModels: DiscoveredModelCache,
  selectedProviderKey: ModelCatalogProviderKey | null,
  selectedModelId: string,
  thinkingEnabled: boolean,
  setSelectedProviderKey: (key: ModelCatalogProviderKey | null) => void,
  setSelectedModelId: (modelId: string) => void,
  setThinkingEnabled: (enabled: boolean) => void,
): void {
  if (configuredProviderKeys.length === 0) {
    if (selectedProviderKey !== null) {
      setSelectedProviderKey(null);
    }
    if (selectedModelId !== "") {
      setSelectedModelId("");
    }
    if (thinkingEnabled) {
      setThinkingEnabled(false);
    }
    return;
  }

  const currentProviderStillValid =
    selectedProviderKey !== null &&
    configuredProviderKeys.includes(selectedProviderKey);

  let nextProviderKey = configuredProviderKeys[0];
  if (currentProviderStillValid) {
    nextProviderKey = selectedProviderKey;
  } else {
    const primaryProviderKey = configuredProviderKeys.find(
      (providerKey) => providerConfigs[providerKey]?.isPrimary,
    );
    if (primaryProviderKey !== undefined) {
      nextProviderKey = primaryProviderKey;
    }
  }

  if (nextProviderKey !== selectedProviderKey) {
    setSelectedProviderKey(nextProviderKey);
  }

  const modelOptions = getProviderModelOptionsWithDiscovery(
    nextProviderKey,
    providerConfigs,
    discoveredModels,
  );
  const preferredModel = providerConfigs[nextProviderKey]?.model?.trim();
  const nextModelId = resolveSyncedModelId(
    selectedProviderKey,
    nextProviderKey,
    selectedModelId,
    preferredModel,
    modelOptions,
  );

  if (nextModelId !== selectedModelId) {
    setSelectedModelId(nextModelId);
  }
}

/** Provider, model, thinking and access-level selection, restored per incident from its provider lock. */
const EMPTY_CONFIGS: Record<string, SavedProviderConfig> = {};
const providerQueryKey = ["incident-provider-configs"];

let incidentProviderUpdatesInstalled = false;

export function installIncidentProviderUpdates(client: QueryClient) {
  incidentProviderUpdatesInstalled = true;
  const refresh = () => { void client.invalidateQueries({ queryKey: providerQueryKey }); };
  window.addEventListener(LLM_PROVIDERS_UPDATED_EVENT, refresh);
  window.addEventListener("focus", refresh);
  return () => {
    incidentProviderUpdatesInstalled = false;
    window.removeEventListener(LLM_PROVIDERS_UPDATED_EVENT, refresh);
    window.removeEventListener("focus", refresh);
  };
}

async function loadIncidentProviders() {
  try {
    const llm = getDesktopApi()?.llm;
    return llm === undefined ? EMPTY_CONFIGS : normalizeProviderConfigs(await llm.getProviders());
  } catch (error) {
    captureIncidentException(error, { operation: "getProviders", source: "incidents" });
    throw error;
  }
}

export function useIncidentProviderSelection(activeId: string | null, client: QueryClient) {
  if (!incidentProviderUpdatesInstalled) throw new Error("installIncidentProviderUpdates(queryClient) must run at app startup before useIncidentProviderSelection renders");
  const available = hasDesktopLlmApi();
  const { data: providerConfigs = EMPTY_CONFIGS, isFetched } = useQuery({
    queryKey: providerQueryKey,
    enabled: available,
    queryFn: loadIncidentProviders,
    retry: false,
    gcTime: 0,
    networkMode: "always",
  }, client);
  const providerConfigsLoaded = !available || isFetched;
  const [selectedProviderKey, setSelectedProviderKey] =
    useState<ModelCatalogProviderKey | null>(null);
  const [selectedModelId, setSelectedModelId] = useState("");
  const discoveredModels = useDiscoveredModels();
  // Access level is per-incident state, persisted in the provider lock.
  // Managed here (not in Composer) so it can be saved/restored per chat.
  const [selectedAccessLevel, setSelectedAccessLevel] = useState<AccessLevel>("auto-accept-edits");
  const [thinkingEnabled, setThinkingEnabled] = useState(false);

  const configuredProviderKeys = useMemo(
    () => listConfiguredProviderKeys(providerConfigs),
    [providerConfigs],
  );
  const providerConfigCount = Object.keys(providerConfigs).length;
  const selectedModelCapability = useMemo<ModelCatalogEntry | undefined>(
    () => {
      if (selectedProviderKey === null) return;
      return getModelCapability(selectedProviderKey, selectedModelId);
    },
    [selectedModelId, selectedProviderKey],
  );

  syncProviderSelectionState(
    configuredProviderKeys,
    providerConfigs,
    discoveredModels,
    selectedProviderKey,
    selectedModelId,
    thinkingEnabled,
    setSelectedProviderKey,
    setSelectedModelId,
    setThinkingEnabled,
  );

  const [previousCapability, setPreviousCapability] = useState(
    selectedModelCapability,
  );
  if (previousCapability !== selectedModelCapability) {
    setPreviousCapability(selectedModelCapability);
    setThinkingEnabled(
      selectedModelCapability?.supportsThinking === true,
    );
  }

  // Restore provider/model/accessLevel for this incident thread on tab switch.
  // Also resets per-session transient UI state (access level).
  function restoreProviderLock(incidentId: string): void {
    // Default access level for the new chat
    const defaultLevel: AccessLevel = "auto-accept-edits";

    if (configuredProviderKeys.length === 0) {
      setSelectedAccessLevel(defaultLevel);
      return;
    }

    const lock = loadProviderLocks()[incidentId];
    if (lock === undefined) {
      // No saved lock — reset access level to default so it doesn't leak from the
      // previous tab. Provider/model stay with the global primary selection.
      // No lock is written here; handleSend saves on first use.
      setSelectedAccessLevel(defaultLevel);
      return;
    }

    // Use the same readiness/selectability criteria as the configured-provider
    // list, so an unready CLI lock can't restore its (possibly elevated)
    // accessLevel and have provider normalization then map it onto a different
    // configured provider — e.g. an inherited 'full-access' on a cloud provider.
    const isAvailable = configuredProviderKeys.includes(lock.providerKey);

    if (!isAvailable) {
      // Saved provider no longer configured — reset access level to default.
      setSelectedAccessLevel(defaultLevel);
      return;
    }

    setSelectedProviderKey(lock.providerKey);
    const opts = getProviderModelOptionsWithDiscovery(
      lock.providerKey,
      providerConfigs,
      discoveredModels,
    );
    if (opts.includes(lock.modelId)) {
      setSelectedModelId(lock.modelId);
    } else {
      // Saved model no longer available for this provider — clear the model so
      // the global selection effect picks a valid default for the new provider,
      // preventing the previous thread's model from leaking into this thread.
      setSelectedModelId("");
    }

    // Restore the supported persisted access level, defaulting to Safe Tools.
    const savedLevel = lock.accessLevel ?? defaultLevel;
    setSelectedAccessLevel(savedLevel);
  }
  const [previousRestoreTarget, setPreviousRestoreTarget] = useState({
    initialized: false,
    activeId,
    configuredProviderCount: configuredProviderKeys.length,
    discoveredModels,
    providerConfigCount,
  });
  if (
    !previousRestoreTarget.initialized ||
    previousRestoreTarget.activeId !== activeId ||
    previousRestoreTarget.configuredProviderCount !== configuredProviderKeys.length ||
    previousRestoreTarget.discoveredModels !== discoveredModels ||
    previousRestoreTarget.providerConfigCount !== providerConfigCount
  ) {
    setPreviousRestoreTarget({
      initialized: true,
      activeId,
      configuredProviderCount: configuredProviderKeys.length,
      discoveredModels,
      providerConfigCount,
    });
    if (activeId !== null) restoreProviderLock(activeId);
  }

  return {
    providerConfigs,
    providerConfigsLoaded,
    selectedProviderKey,
    setSelectedProviderKey,
    selectedModelId,
    setSelectedModelId,
    selectedAccessLevel,
    setSelectedAccessLevel,
    thinkingEnabled,
    setThinkingEnabled,
    configuredProviderKeys,
    selectedModelCapability,
  };
}
