import { toast } from "sonner";
import { useTranslation } from "@bitsentry-ce/i18n";
import { getErrorMessage } from "@bitsentry-ce/core/shared/errors";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogTitle, AlertDialogTrigger,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { useDamagedPlugins, useInstallPluginFromIndex, useRemoveDamagedPlugin } from "../services/hooks";

/** Installed plugins that could not be loaded, with the reason and a way out. */
export function DamagedPlugins() {
  const { t } = useTranslation();
  const { data: damaged = [] } = useDamagedPlugins();
  const install = useInstallPluginFromIndex();
  const remove = useRemoveDamagedPlugin();
  const busy = install.isPending || remove.isPending;
  const fail = (key: string) => (error: unknown) => { toast.error(t(key, { reason: getErrorMessage(error) })); };

  if (damaged.length === 0) return null;
  return (
    <ul className="divide-y divide-border rounded-lg border border-border">
      {damaged.map(({ id, reason }) => (
        <li key={id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1 basis-64">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium text-foreground">{id}</span>
              <Badge variant="warning">{t("common.dataSourcesManager.damagedBadge")}</Badge>
            </div>
            <p className="mt-1 break-words text-xs text-muted-foreground">{t("common.dataSourcesManager.damagedReason", { reason })}</p>
          </div>
          <div className="flex shrink-0 gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              aria-label={`${t("common.dataSourcesManager.installAgain")} ${id}`}
              onClick={() => {
                install.mutate({ name: id }, {
                  onSuccess: () => { toast.success(t("common.dataSourcesManager.installSuccess")); },
                  onError: fail("common.dataSourcesManager.installFailed"),
                });
              }}
            >
              {t("common.dataSourcesManager.installAgain")}
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button size="sm" variant="outline" disabled={busy} aria-label={`${t("common.dataSourcesManager.removeSource")} ${id}`}>
                  {t("common.dataSourcesManager.removeSource")}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{`${t("common.dataSourcesManager.removeSource")} ${id}`}</AlertDialogTitle>
                  <AlertDialogDescription>{t("common.dataSourcesManager.removeDamagedConfirm")}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{t("common.actions.cancel")}</AlertDialogCancel>
                  <AlertDialogAction
                    disabled={busy}
                    onClick={() => { remove.mutate(id, { onError: fail("common.dataSourcesManager.removeDamagedFailed") }); }}
                  >
                    {t("common.dataSourcesManager.removeSource")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        </li>
      ))}
    </ul>
  );
}
