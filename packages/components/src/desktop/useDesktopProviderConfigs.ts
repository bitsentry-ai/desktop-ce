import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { getDesktopApi, type DesktopSavedLlmProviderConfig } from "../services/desktop-api";
import { captureIncidentException } from "../investigation/incidents/incidentDesktopApi";

export type DesktopProviderConfigMap = Record<string, DesktopSavedLlmProviderConfig>;

const providerConfigsKey = [CE_QUERY_KEY_PREFIX, "desktop-provider-configs"] as const;

async function loadProviders(): Promise<DesktopProviderConfigMap> {
  const llm = getDesktopApi()?.llm;
  if (llm === undefined) return {};
  try {
    return await llm.getProviders();
  } catch (error) {
    console.error("Failed to load LLM providers:", error);
    captureIncidentException(error, { operation: "getProviders", source: "provider-config-store" });
    throw error;
  }
}

export async function refreshDesktopProviderConfigs(client: QueryClient): Promise<void> {
  await client.cancelQueries({ queryKey: providerConfigsKey });
  await client.invalidateQueries({ queryKey: providerConfigsKey });
}

export function useDesktopProviderConfigs() {
  const query = useQuery({
    queryKey: providerConfigsKey,
    queryFn: loadProviders,
    staleTime: Infinity,
    refetchOnWindowFocus: "always",
    retry: false,
    networkMode: "always",
  });
  return { providers: query.data ?? {}, loaded: !query.isPending, error: query.error };
}
