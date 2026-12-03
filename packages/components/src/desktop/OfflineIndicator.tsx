import { Alert, AlertDescription } from "@bitsentry-ce/components/ui/alert";
import { useTranslation } from "@bitsentry-ce/i18n";
import { useOnlineStatus } from "../hooks/useOnlineStatus";

export interface OfflineIndicatorProps {
  getDesktopConnectionStatus: () => boolean;
}

export default function OfflineIndicator({ getDesktopConnectionStatus }: OfflineIndicatorProps) {
  const { t } = useTranslation();
  const isOnline = useOnlineStatus(getDesktopConnectionStatus);
  if (isOnline) return null;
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
