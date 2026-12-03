import { useQuery, type QueryClient } from "@tanstack/react-query";
import { getDesktopApi } from "../services/desktop-api";

const key = ["desktop-updater"] as const;

/** Keep mounted updater views in sync with the preload event stream. */
let desktopUpdaterInstalled = false;

export function installDesktopUpdater(client: QueryClient) {
  desktopUpdaterInstalled = true;
  const stop = getDesktopApi()?.updater?.onState((state) => {
    void client.cancelQueries({ queryKey: key }, { revert: false });
    client.setQueriesData({ queryKey: key }, state);
  });
  return () => {
    desktopUpdaterInstalled = false;
    stop?.();
  };
}

export function useDesktopUpdaterState(view: "banner" | "settings" | "navbar", client?: QueryClient) {
  const updater = getDesktopApi()?.updater;
  if (updater !== undefined && !desktopUpdaterInstalled) throw new Error("installDesktopUpdater(queryClient) must run at app startup before useDesktopUpdaterState renders");
  const query = useQuery({
    queryKey: [...key, view],
    queryFn: () => {
      if (updater === undefined) throw new Error("Desktop updater is unavailable.");
      return updater.getState();
    },
    enabled: updater !== undefined,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    networkMode: "always",
  }, client);
  return query.data ?? null;
}
