import { useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "@bitsentry-ce/i18n";
import type { installDesktopState } from "./DesktopStateBootstrap";

export interface DesktopStateBootstrapProps {
  children: ReactNode;
  workspace: ReturnType<typeof installDesktopState>;
}

export function DesktopStateBootstrapView({ children, workspace }: DesktopStateBootstrapProps) {
  const { t } = useTranslation();
  const ready = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot, workspace.getSnapshot);
  if (!ready) {
    return (
      <div className="auth-loading">
        <p>{t("common.desktopStateBootstrap.loadingWorkspace")}</p>
      </div>
    );
  }

  return <>{children}</>;
}
