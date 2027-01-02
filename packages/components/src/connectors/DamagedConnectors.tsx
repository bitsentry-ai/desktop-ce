import { useState } from "react";
import { toast } from "sonner";
import { useTranslation } from "@bitsentry-ce/i18n";
import { getErrorMessage } from "@bitsentry-ce/core/shared/errors";
import { Badge } from "../ui/badge";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { useDamagedConnectors, useInstallConnectorFromIndex, useRemoveDamagedConnector } from "../services/hooks";

/** Installed connectors that could not be loaded, with the reason and a way out. */
export function DamagedConnectors() {
  const { t } = useTranslation();
  const { data: damaged = [] } = useDamagedConnectors();
  const install = useInstallConnectorFromIndex();
  const remove = useRemoveDamagedConnector();
  const [removing, setRemoving] = useState<string | null>(null);
  const busy = install.isPending || remove.isPending;
  const fail = (key: string) => (error: unknown) => { toast.error(t(key, { reason: markHiddenCharacters(getErrorMessage(error)) })); };

  if (damaged.length === 0) return null;
  return (
    <>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {damaged.map(({ id, reason }) => (
          <li key={id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0 flex-1 basis-64">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-medium text-foreground">{markHiddenCharacters(id)}</span>
                <Badge variant="warning">{t("common.dataSourcesManager.damagedBadge")}</Badge>
              </div>
              <p className="mt-1 break-words text-xs text-muted-foreground">{t("common.dataSourcesManager.damagedReason", { reason: markHiddenCharacters(reason) })}</p>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={`${t("common.dataSourcesManager.installAgain")} ${markHiddenCharacters(id)}`}
                onClick={() => {
                  install.mutate({ name: id }, {
                    onSuccess: () => { toast.success(t("common.dataSourcesManager.installSuccess")); },
                    onError: fail("common.dataSourcesManager.installFailed"),
                  });
                }}
              >
                {t("common.dataSourcesManager.installAgain")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={`${t("common.dataSourcesManager.removeSource")} ${markHiddenCharacters(id)}`}
                onClick={() => { setRemoving(id); }}
              >
                {t("common.dataSourcesManager.removeSource")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {removing !== null && (
        <ConfirmDialog
          title={t("settings.connectorConnections.removeTitle", { name: markHiddenCharacters(removing) })}
          description={t("common.dataSourcesManager.removeDamagedConfirm")}
          action={t("common.dataSourcesManager.removeSource")}
          onConfirm={() => { remove.mutate(removing, { onError: fail("common.dataSourcesManager.removeDamagedFailed") }); }}
          onClose={() => { setRemoving(null); }}
        />
      )}
    </>
  );
}
