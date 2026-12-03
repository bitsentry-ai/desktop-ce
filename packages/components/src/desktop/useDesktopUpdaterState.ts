import { useQuery, type QueryClient } from "@tanstack/react-query";
import { getDesktopApi } from "../services/desktop-api";

const key = ["desktop-updater"] as const;

/** Keep mounted updater views in sync with the preload event stream. */
export function installDesktopUpdater(client: QueryClient) {
  return getDesktopApi()?.updater?.onState((state) => {
    void client.cancelQueries({ queryKey: key }, { revert: false });
    client.setQueriesData({ queryKey: key }, state);
  });
}

export function useDesktopUpdaterState(view: "banner" | "settings" | "navbar", onError?: () => void, client?: QueryClient) {
  const updater = getDesktopApi()?.updater;
  const query = useQuery({
    queryKey: [...key, view],
    queryFn: async ({ signal }) => {
      if (updater === undefined) throw new Error("Desktop updater is unavailable.");
      try {
        return await updater.getState();
      } catch (error) {
        if (!signal.aborted) onError?.();
        throw error;
      }
    },
    enabled: updater !== undefined,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    networkMode: "always",
  }, client);
  return query.data ?? null;
}
