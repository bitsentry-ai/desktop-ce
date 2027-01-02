import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getErrorMessage } from "@bitsentry-ce/core/shared/errors";
import { useLocale, useTranslation } from "@bitsentry-ce/i18n";
import { AlertTriangle, Check, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { useCopyFeedback } from "../hooks/useCopyFeedback";
import { useToast } from "../hooks/use-toast";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { shortRelativeTime } from "../page/short-relative-time";
import { FetchErrorState } from "../runbook/results/ResultsStates";
import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { settingsDescriptionClass, settingsSectionTitleClass } from "./SettingsRow";
import type { McpAccessClientPort, McpAccessState } from "./mcp-access-client";

const ACCESS_KEY = [CE_QUERY_KEY_PREFIX, "mcp-access"] as const;
const EXPIRY_DAYS = ["30", "90", "365"] as const;

function CopyField({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation();
  const { copied, confirmCopy } = useCopyFeedback(2_000);
  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium">{label}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 rounded-md border border-border bg-muted/40 px-3 py-1.5 text-xs [overflow-wrap:anywhere]">{value}</code>
        <Button type="button" variant="outline" size="sm" onClick={() => { void navigator.clipboard.writeText(value).then(confirmCopy).catch(() => undefined); }}>
          {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          {t(copied ? "common.markdown.copied" : "settings.mcpAccess.copy")}
        </Button>
      </div>
    </div>
  );
}

/** Settings for the personal keys that let other apps use BitSentry over MCP. */
export function McpAccessSettingsSection({ client }: { client: McpAccessClientPort }) {
  const { t } = useTranslation();
  const { locale } = useLocale();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [expiryDays, setExpiryDays] = useState<string>("90");
  const [target, setTarget] = useState<McpAccessState["keys"][number] | null>(null);
  const access = useQuery({ queryKey: ACCESS_KEY, queryFn: () => client.get() });
  const { url, isPortTaken, keys } = access.data ?? { url: null, keys: [] };
  const changed = {
    onSettled: () => queryClient.invalidateQueries({ queryKey: ACCESS_KEY }),
    onError: (error: Error) => { toast({ title: t("settings.mcpAccess.failed"), description: getErrorMessage(error), variant: "destructive" }); },
  };
  const create = useMutation({ mutationFn: () => client.createKey(name.trim(), Number(expiryDays)), ...changed, onSuccess: () => { setName(""); } });
  const remove = useMutation({ mutationFn: (id: string) => client.deleteKey(id), ...changed, onSuccess: () => { create.reset(); } });
  const changePort = useMutation({ mutationFn: async () => { await client.changePort?.(); }, ...changed });

  return (
    <section aria-labelledby="mcp-access-title" data-tour="mcp-access" className="space-y-4">
      <div>
        <h3 id="mcp-access-title" className={settingsSectionTitleClass}>{t("settings.mcpAccess.title")}</h3>
        <p className={settingsDescriptionClass}>{t("settings.mcpAccess.description")}</p>
      </div>
      {access.isLoadingError && <FetchErrorState title={t("settings.mcpAccess.loadFailed")} error={access.error} onRetry={() => { void access.refetch(); }} />}
      {isPortTaken === true && (
        <div role="alert" data-tour="mcp-access-port" className="flex flex-wrap items-center gap-3 rounded-lg border border-[hsl(var(--warning)/0.35)] bg-[hsl(var(--warning)/0.06)] p-3 text-sm">
          <AlertTriangle className="size-4 shrink-0 text-[hsl(var(--warning-text))]" aria-hidden="true" />
          <p className="min-w-0 flex-1">{t("settings.mcpAccess.portTaken")}</p>
          {client.changePort && <Button type="button" variant="outline" size="sm" disabled={changePort.isPending} onClick={() => { changePort.mutate(); }}>{t("settings.mcpAccess.changePort")}</Button>}
        </div>
      )}
      {url !== null && keys.length > 0 && <CopyField label={t("settings.mcpServers.form.url")} value={url} />}
      <form data-tour="mcp-access-create" className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
        <div className="min-w-48 flex-1 space-y-1.5">
          <Label htmlFor="mcp-access-name">{t("settings.mcpAccess.name")}</Label>
          <Input id="mcp-access-name" value={name} maxLength={80} placeholder={t("settings.mcpAccess.nameExample")} onChange={(event) => { setName(event.target.value); }} />
        </div>
        {client.keysExpire === true && (
          <div className="w-36 space-y-1.5">
            <Label htmlFor="mcp-access-expiry">{t("settings.mcpAccess.expiry")}</Label>
            <Select value={expiryDays} onValueChange={setExpiryDays}>
              <SelectTrigger id="mcp-access-expiry"><SelectValue /></SelectTrigger>
              <SelectContent>{EXPIRY_DAYS.map((days) => <SelectItem key={days} value={days}>{t("settings.mcpAccess.expiryDays", { days })}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        )}
        <Button type="submit" disabled={name.trim() === "" || create.isPending}><Plus className="size-4" aria-hidden="true" />{t("settings.mcpAccess.create")}</Button>
      </form>
      {create.data && (
        <div role="status" className="space-y-2 rounded-lg border border-border bg-card p-4">
          <CopyField label={t("settings.mcpAccess.newKey")} value={create.data.key} />
          <p className={settingsDescriptionClass}>{t("settings.mcpAccess.newKeyHint")}</p>
        </div>
      )}
      {keys.length > 0 && (
        <ul data-tour="mcp-access-keys" className="divide-y divide-border rounded-lg border border-border bg-card">
          {keys.map((key) => (
            <li key={key.id} className="flex items-center gap-3 px-4 py-3">
              <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{markHiddenCharacters(key.name)}</p>
                <p className="text-xs text-muted-foreground">
                  <code>{`${key.prefix}…`}</code>
                  {` · ${t("settings.mcpAccess.created", { time: shortRelativeTime(key.createdAt, t) })} · `}
                  {key.lastUsedAt === null ? t("settings.mcpAccess.neverUsed") : t("settings.mcpAccess.lastUsed", { time: shortRelativeTime(key.lastUsedAt, t) })}
                  {key.expiresAt !== undefined && ` · ${t("settings.mcpAccess.expires", { date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(key.expiresAt)) })}`}
                </p>
              </div>
              <Button type="button" variant="ghost" size="sm" aria-label={t("settings.mcpAccess.deleteLabel", { name: markHiddenCharacters(key.name) })} onClick={() => { setTarget(key); }}><Trash2 className="size-4" aria-hidden="true" /></Button>
            </li>
          ))}
        </ul>
      )}
      {target !== null && <ConfirmDialog title={t("settings.mcpAccess.deleteTitle", { name: markHiddenCharacters(target.name) })} description={t("settings.mcpAccess.deleteDescription")} action={t("common.actions.delete")} onConfirm={() => { remove.mutate(target.id); setTarget(null); }} onClose={() => { setTarget(null); }} />}
    </section>
  );
}
