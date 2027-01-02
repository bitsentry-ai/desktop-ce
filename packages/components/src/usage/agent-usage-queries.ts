import { useQuery } from "@tanstack/react-query";
import { loadNamespaces, useTranslation } from "@bitsentry-ce/i18n";
import { AGENT_PROVIDER_KEYS, type AgentUsageAccess, type AgentUsageApi } from "@bitsentry-ce/core/features/agent-usage";
import { AGENT_USAGE_QUERY_KEY } from "../settings/codingAgentAccounts";

const LIMITS_STALE_MS = 10 * 60_000;

export function requireUsage(usage: AgentUsageApi | undefined, message: string): AgentUsageApi {
  if (usage === undefined) throw new Error(message);
  return usage;
}

/** True when usage access is on for at least one coding agent. */
export function anyUsageAccessOn(access: Partial<AgentUsageAccess>): boolean {
  return AGENT_PROVIDER_KEYS.some((provider) => access[provider] === true);
}

/** The per-agent usage access switches, shared by the Usage page and the sidebar usage bar. */
export function useAgentUsageAccessQuery(usage: AgentUsageApi | undefined) {
  const { t } = useTranslation();
  const unavailable = t("usage.unavailable");
  return useQuery({
    queryKey: [...AGENT_USAGE_QUERY_KEY, "access"],
    enabled: usage !== undefined,
    networkMode: "always",
    retry: false,
    queryFn: () => requireUsage(usage, unavailable).getAccess(),
  });
}

/** Query key of the plan limits report, so "Check again" can put a fresh report where every reader sees it. */
export const AGENT_LIMITS_QUERY_KEY = [...AGENT_USAGE_QUERY_KEY, "limits"] as const;

/**
 * The plan limits report, shared by the Usage page and the sidebar usage bar. It stays fresh for 10 minutes and is
 * read again when the window regains focus after that; the main process caches its own read for 5 minutes.
 */
export function useAgentLimitsQuery(usage: AgentUsageApi | undefined, enabled: boolean) {
  const { t } = useTranslation();
  const unavailable = t("usage.unavailable");
  return useQuery({
    queryKey: AGENT_LIMITS_QUERY_KEY,
    enabled: enabled && usage !== undefined,
    networkMode: "always",
    retry: false,
    staleTime: LIMITS_STALE_MS,
    refetchOnWindowFocus: true,
    // The sidebar names the limit in words that otherwise load with the Usage page.
    queryFn: () =>
      Promise.all([requireUsage(usage, unavailable).getLimits({ refresh: false }), loadNamespaces(["usage"])]).then(([report]) => report),
  });
}
