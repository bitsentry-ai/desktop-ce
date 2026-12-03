import { useSyncExternalStore } from "react";
import { Alert, AlertDescription } from "@bitsentry-ce/components/ui/alert";
import { useTranslation } from "@bitsentry-ce/i18n";

import { useNow } from "../hooks/useNow";

const CONNECTION_EVENT_NAME = "bitsentry:connection-status";

function subscribe(listener: () => void) {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  window.addEventListener(CONNECTION_EVENT_NAME, listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
    window.removeEventListener(CONNECTION_EVENT_NAME, listener);
  };
}

export interface OfflineIndicatorProps {
  getDesktopConnectionStatus: () => boolean;
}

export default function OfflineIndicator({
  getDesktopConnectionStatus,
}: OfflineIndicatorProps) {
  const { t } = useTranslation();
  useNow(10_000);
  const isOnline = useSyncExternalStore(
    subscribe,
    getDesktopConnectionStatus,
    getDesktopConnectionStatus,
  );

  if (isOnline) {
    return null;
  }

  return (
    <Alert
      variant="destructive"
      className="fixed bottom-4 right-4 z-50 w-auto max-w-sm"
    >
      <AlertDescription>
        {t("common.offlineIndicator.youAreOfflineLocalData")}
      </AlertDescription>
    </Alert>
  );
}
