import { useState, type ReactNode } from "react";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, ChevronDown, Copy, ExternalLink, FileJson, Globe, Loader2, LogIn, LogOut, Pencil, Plus, Radio, RefreshCw, Search, Server, Terminal, Trash2, Zap } from "lucide-react";
import { DEFAULT_MCP_TOOL_POLICY, mcpServerNameSchema, parseCredentialDestination, slugifyMcpServerName, type McpJsonImportResult, type McpServerConfig, type McpToolRiskLevel, type McpTransportType } from "@bitsentry-ce/core/features/mcp";
import { useTranslation } from "@bitsentry-ce/i18n";
import { useCopyFeedback } from "../hooks/useCopyFeedback";
import { useToast } from "../hooks/use-toast";
import { CatalogRow, CatalogSection } from "../connectors/ConnectorCatalog";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { cn } from "../lib/utils";
import { FetchErrorState } from "../runbook/results/ResultsStates";
import { CE_QUERY_KEY_PREFIX } from "../services/ceQueryKeyPrefix";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { McpServerDialog, type McpServerDialogSavePayload } from "./McpServerDialog";
import { SettingsEmptyState } from "./SettingsEmptyState";
import { SettingsSwitch } from "./SettingsMasterDetail";
import { settingsDescriptionClass, settingsPageTitleClass } from "./SettingsRow";
import { DESKTOP_MCP_FORM_OPTIONS, type DiscoveredAgentMcpServer, type McpServerDetails, type McpServerFormOptions, type McpServerListItem, type McpServersClientPort, type McpToolListItem } from "./mcp-servers-client";

const SERVERS_KEY = [CE_QUERY_KEY_PREFIX, "mcp-servers"] as const;
const TOOLS_KEY = [CE_QUERY_KEY_PREFIX, "mcp-server-tools"] as const; const DISCOVERY_KEY = [CE_QUERY_KEY_PREFIX, "mcp-agent-discovery"] as const;
const SAFE_IMG_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const RISK_KEY: Record<McpToolRiskLevel, string> = { read: "settings.mcpServers.risk.read", write: "settings.mcpServers.risk.write", unknown: "settings.mcpServers.risk.unknown" };
const AGENT_KEY = { claude: "settings.mcpServers.agent.claude", codex: "settings.mcpServers.agent.codex", cursor: "settings.mcpServers.agent.cursor", antigravity: "settings.mcpServers.agent.antigravity", kiro: "settings.mcpServers.agent.kiro" };

/** Props for {@link McpServersSettingsSection}. */
export interface McpServersSettingsSectionProps<Item extends McpServerListItem = McpServerListItem> {
  id?: string; className?: string; client: McpServersClientPort<Item>; onOpenExternalUrl?: (url: string) => void;
  /** Draws the section as a part of the connector catalog: a heading that says how MCP servers run, the servers, then a row that adds one. */
  catalog?: boolean;
  formOptions?: McpServerFormOptions;
  /** Set for a user who may look but not change anything; the texts say why. */
  readOnly?: { hint: string; tooltip: string };
  toolsHint?: string;
  /** Replaces the policy badge of a tool, for example with a control that changes the policy. */
  renderToolPolicy?: (server: Item, tool: McpToolListItem, onChanged: () => Promise<void>) => ReactNode;
}
interface DialogState { mode: "create" | "edit" | "import"; server?: McpServerDetails; initialConfig?: McpServerConfig; valuesToEnterHint?: string[] }

const errText = (err: unknown, fallback: string) => (err instanceof Error && err.message.trim().length > 0 ? markHiddenCharacters(err.message) : fallback);
const isRemote = (t: McpTransportType) => t === "http" || t === "sse";
const BROKEN_STATUSES = new Set<McpServerListItem["status"]>(["error", "auth_required", "degraded", "disconnected", "unreachable"]);
const needsAttention = (s: McpServerListItem) => s.enabled && (s.signIn === "unreachable" || s.signIn === "signed-out" || BROKEN_STATUSES.has(s.status));
const shortPath = (p: string) => { const m = /^\/(?:Users|home)\/[^/]+(\/.*)$/.exec(p.replace(/\\/g, "/")); return markHiddenCharacters(m ? `~${m[1]}` : p); };
function statusMeta(s: McpServerListItem) {
  if (!s.enabled) return { dot: "bg-muted-foreground/50", key: "settings.mcpServers.status.disabled" };
  if (s.status === "auth_required" || s.signIn === "signed-out") return { dot: "bg-[hsl(var(--warning))]", key: "settings.mcpServers.status.signedOut" };
  if (s.status === "degraded") return { dot: "bg-[hsl(var(--warning))]", key: "settings.mcpServers.status.degraded" };
  if (s.signIn === "unreachable" || s.status === "unreachable") return { dot: "bg-destructive", key: "settings.mcpServers.status.unreachable" };
  if (s.status === "error") return { dot: "bg-destructive", key: "settings.mcpServers.status.error" };
  if (s.status === "connected" || s.signIn === "signed-in") return { dot: "bg-[hsl(var(--success))]", key: "settings.mcpServers.status.connected" };
  return s.status === "disconnected" ? { dot: "bg-muted-foreground", key: "settings.mcpServers.status.disconnected" } : { dot: "bg-muted-foreground", key: "settings.mcpServers.status.idle" };
}
function discoveredToConfig(s: DiscoveredAgentMcpServer): McpServerConfig {
  const cleaned = slugifyMcpServerName(s.name);
  const name = mcpServerNameSchema.safeParse(cleaned).success ? cleaned : "imported-server";
  const vars = (m: DiscoveredAgentMcpServer["env"]) => Object.entries(m).map(([k, v]) => ({ name: k, value: v.sensitive ? "" : v.value, sensitive: v.sensitive }));
  const transport: McpServerConfig["transport"] = s.transport === "stdio" ? { type: "stdio", command: s.command ?? "", args: [...(s.args ?? [])], env: vars(s.env), ...(s.cwd ? { cwd: s.cwd } : {}) } : { type: s.transport, url: s.url ?? "", headers: vars(s.headers) };
  return { name, enabled: false, eager: false, transport, toolPolicy: { ...DEFAULT_MCP_TOOL_POLICY }, trustReadOnlyHints: false, timeoutMs: 30_000 };
}
type ToastInput = Parameters<ReturnType<typeof useToast>["toast"]>[0];
/** Runs a change on the server, tells the user how it went and loads the list again. */
function useServerAction<Input, Result>(run: (input: Input) => Promise<Result>, describe: (result: Result, input: Input) => ToastInput, options: { onDone?: () => void; onError?: (message: string) => void } = {}) {
  const { t } = useTranslation(); const { toast } = useToast(); const qc = useQueryClient();
  const reload = () => Promise.all([SERVERS_KEY, TOOLS_KEY].map((queryKey) => qc.invalidateQueries({ queryKey })));
  return useMutation({
    mutationFn: run,
    onSuccess: (result, input) => { options.onDone?.(); toast(describe(result, input)); return reload(); },
    onError: (error) => {
      const title = t("settings.mcpServers.actionFailed"); const description = errText(error, title);
      if (options.onError) { options.onError(description); return; }
      toast({ title, description, variant: "destructive" }); void reload();
    },
  });
}
function ServerIcon({ type, icon }: { type: McpTransportType; icon?: string }) {
  if (icon && SAFE_IMG_RE.test(icon)) return <img src={icon} alt="" aria-hidden="true" className="size-4 shrink-0 rounded-sm object-contain" />;
  if (type === "stdio") return <Terminal className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  return type === "sse" ? <Radio className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /> : <Globe className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}
function OAuthDialogBody({ id, name, client, onOpenExternalUrl, onSignedIn, onClose }: { id: string; name: string; client: NonNullable<McpServersClientPort["oauth"]>; onOpenExternalUrl?: (url: string) => void; onSignedIn: () => void; onClose: () => void }) {
  const { t } = useTranslation(); const [callbackUrl, setCallbackUrl] = useState(""); const { copied, confirmCopy } = useCopyFeedback(2_000);
  const start = useQuery({ queryKey: [CE_QUERY_KEY_PREFIX, "mcp-oauth", id], queryFn: () => client.start(id), staleTime: Number.POSITIVE_INFINITY, gcTime: 0, retry: false, refetchOnWindowFocus: false });
  const complete = useMutation({ mutationFn: (url: string) => client.complete(id, url), onSuccess: onSignedIn });
  const authUrl = start.data?.authorizationUrl ?? null; const safeUrl = authUrl !== null && parseCredentialDestination(authUrl).ok;
  const openPage = () => { if (authUrl && safeUrl) { if (onOpenExternalUrl) { onOpenExternalUrl(authUrl); } else { window.open(authUrl, "_blank", "noopener,noreferrer"); } } };
  return (<>
    <DialogHeader><DialogTitle>{t("settings.mcpServers.oauthTitle", { name: markHiddenCharacters(name) })}</DialogTitle><DialogDescription>{t("settings.mcpServers.oauthDescription")}</DialogDescription></DialogHeader>
    {start.isFetching && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden="true" />{t("settings.mcpServers.loading")}</div>}
    {start.isError && <Alert variant="destructive"><AlertDescription className="[overflow-wrap:anywhere]">{errText(start.error, t("settings.mcpServers.actionFailed"))}</AlertDescription></Alert>}
    {!start.isFetching && authUrl !== null && <div className="space-y-3">
      {!safeUrl && <Alert variant="destructive"><AlertDescription>{t("settings.mcpServers.oauthUnsafeUrl")}</AlertDescription></Alert>}
      <div className="flex flex-wrap gap-2"><Button type="button" disabled={!safeUrl} onClick={openPage}><ExternalLink className="size-4" aria-hidden="true" />{t("settings.mcpServers.oauthOpen")}</Button><Button type="button" variant="outline" onClick={() => { void navigator.clipboard.writeText(authUrl).then(confirmCopy).catch(() => undefined); }}>{copied ? <Check className="size-4" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}{t(copied ? "settings.mcpServers.oauthCopied" : "settings.mcpServers.oauthCopy")}</Button></div>
      <p className="text-xs text-muted-foreground">{t(start.data?.loopbackSupported ? "settings.mcpServers.oauthLoopbackHint" : "settings.mcpServers.oauthPasteHint")}</p>
      <div className="space-y-1"><Label htmlFor="mcp-cb">{t("settings.mcpServers.oauthCallback")}</Label><Input id="mcp-cb" value={callbackUrl} maxLength={16_384} autoComplete="off" spellCheck={false} className="font-mono text-xs" onChange={(e) => { setCallbackUrl(e.target.value); }} /></div>
    </div>}
    {complete.isError && <Alert variant="destructive"><AlertDescription className="[overflow-wrap:anywhere]">{errText(complete.error, t("settings.mcpServers.actionFailed"))}</AlertDescription></Alert>}
    <DialogFooter><Button type="button" variant="outline" onClick={onClose}>{t("common.actions.cancel")}</Button>{(start.isError || complete.isError) && <Button type="button" variant="outline" onClick={() => { setCallbackUrl(""); complete.reset(); void start.refetch(); }}>{t("common.actions.tryAgain")}</Button>}<Button type="button" disabled={start.isFetching || !authUrl || !callbackUrl.trim() || complete.isPending} onClick={() => { complete.mutate(callbackUrl.trim()); }}>{complete.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("settings.mcpServers.oauthFinish")}</Button></DialogFooter>
  </>);
}
function ToolCatalog({ server, listTools, hint, renderPolicy }: { server: McpServerListItem; listTools: McpServersClientPort["listTools"]; hint?: string; renderPolicy?: (tool: McpToolListItem) => ReactNode }) {
  const { t } = useTranslation();
  const q = useQuery({ queryKey: [...TOOLS_KEY, server.id], queryFn: listTools ? () => listTools(server.id) : skipToken, initialData: server.tools, staleTime: 30_000 });
  if (q.isLoading) return <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" aria-hidden="true" />{t("settings.mcpServers.loading")}</div>;
  if (q.isError) return <p className="py-2 text-xs text-destructive">{errText(q.error, t("settings.mcpServers.toolsLoadFailed"))}</p>;
  const tools = (listTools ? q.data : server.tools) ?? [];
  if (tools.length === 0) return <p className="py-2 text-xs text-muted-foreground">{t("settings.mcpServers.toolsEmpty")}</p>;
  return <div className="space-y-2">
    {hint !== undefined && <p className="text-xs text-muted-foreground">{hint}</p>}
    <ul className="divide-y divide-border rounded-md border border-border bg-muted/20">{tools.map((tool) => <li key={tool.canonicalName} className="flex flex-wrap items-center gap-2 px-3 py-2">
      <div className="min-w-0 flex-1"><p className="font-mono text-xs font-medium [overflow-wrap:anywhere]">{markHiddenCharacters(tool.toolName)}</p>{tool.description.trim() && <p className="line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]" title={markHiddenCharacters(tool.description)}>{markHiddenCharacters(tool.description)}</p>}</div>
      <Badge variant={tool.riskLevel === "read" ? "secondary" : "warning"}>{t(RISK_KEY[tool.riskLevel])}</Badge>
      {renderPolicy ? renderPolicy(tool) : <Badge variant="outline">{t(`settings.mcpServers.policy.${tool.policyMode}`)}</Badge>}
    </li>)}</ul>
  </div>;
}
function ImportJsonBody({ parse, failure, isPending, onClose, onImport }: { parse: McpServerFormOptions["parseJsonImport"]; failure: string | null; isPending: boolean; onClose: () => void; onImport: (v: { rawJson: string; enableImported: boolean }) => void }) {
  const { t } = useTranslation(); const [rawJson, setRawJson] = useState(""); const [enableImported, setEnableImported] = useState(false);
  let preview: McpJsonImportResult | null = null; let error = failure;
  if (rawJson.trim()) { try { preview = parse(rawJson); } catch (e) { error = e instanceof Error ? e.message : String(e); } }
  return (<>
    <DialogHeader><DialogTitle>{t("settings.mcpServers.importJson")}</DialogTitle><DialogDescription>{t("settings.mcpServers.importDescription")}</DialogDescription></DialogHeader>
    <Textarea value={rawJson} disabled={isPending} rows={8} spellCheck={false} className="font-mono text-xs" placeholder={t("settings.mcpServers.importExample")} onChange={(e) => { setRawJson(e.target.value); }} />
    <div className="flex items-center justify-between rounded-md border border-border p-2.5"><span className="text-sm">{t("settings.mcpServers.importEnable")}</span><SettingsSwitch checked={enableImported} disabled={isPending} label={t("settings.mcpServers.importEnable")} onCheckedChange={setEnableImported} /></div>
    {error !== null && <Alert variant="destructive"><AlertDescription className="font-mono text-xs [overflow-wrap:anywhere]">{markHiddenCharacters(error)}</AlertDescription></Alert>}
    {preview !== null && <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3 text-xs">
      <p className="font-medium">{t("settings.mcpServers.importPreview", { count: preview.servers.length, dropped: preview.dropped.length })}</p>
      {preview.servers.map((s) => <div key={s.name} className="flex items-center gap-2 font-mono"><ServerIcon type={s.transport.type} /><span>{markHiddenCharacters(s.name)}</span><Badge variant="outline">{s.transport.type}</Badge><span className="min-w-0 flex-1 truncate text-muted-foreground">{markHiddenCharacters(s.transport.type === "stdio" ? s.transport.command : s.transport.url)}</span></div>)}
      {preview.valuesToEnter.length > 0 && <Alert variant="warning"><AlertDescription className="text-xs [overflow-wrap:anywhere]">{t("settings.mcpServers.secretsStrippedHint", { names: preview.valuesToEnter.map((v) => markHiddenCharacters(`${v.server}.${v.name}`)).join(", ") })}</AlertDescription></Alert>}
      {preview.rejected.length > 0 && <p className="font-medium text-destructive">{t("settings.mcpServers.importRejected", { count: preview.rejected.length })}</p>}
      {preview.rejected.map((entry) => <p key={entry.name} className="[overflow-wrap:anywhere]"><span className="font-mono">{markHiddenCharacters(entry.name)}</span>{` · ${markHiddenCharacters(entry.reason)}`}</p>)}
    </div>}
    <DialogFooter><Button type="button" variant="outline" disabled={isPending} onClick={onClose}>{t("common.actions.cancel")}</Button><Button type="button" disabled={isPending || !preview || preview.servers.length === 0} onClick={() => { onImport({ rawJson, enableImported }); }}>{isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("common.actions.import")}</Button></DialogFooter>
  </>);
}
function ServerRow({ server, listTools, hasSignIn, busy, readOnlyTooltip, toolsHint, renderPolicy, onToggle, onProbe, onRefresh, onSignIn, onSignOut, onEdit, onDelete }: {
  server: McpServerListItem; listTools: McpServersClientPort["listTools"]; hasSignIn: boolean;
  busy: { probe: boolean; refresh: boolean; toggle: boolean; signOut: boolean };
  readOnlyTooltip?: string; toolsHint?: string; renderPolicy?: (tool: McpToolListItem) => ReactNode;
  onToggle: (e: boolean) => void; onProbe: () => void; onRefresh: () => void; onSignIn: () => void; onSignOut: () => void; onEdit: () => void; onDelete: () => void;
}) {
  const { t } = useTranslation(); const [opened, setOpened] = useState(false); const readOnly = readOnlyTooltip !== undefined;
  const safeName = markHiddenCharacters(server.name); const status = statusMeta(server); const label = t(status.key); const target = markHiddenCharacters(server.targetSummary); const canSignIn = hasSignIn && isRemote(server.transportType) && !readOnly;
  const toggle = <SettingsSwitch checked={server.enabled} disabled={busy.toggle || readOnly} label={safeName} onCheckedChange={onToggle} />;
  return (
    <div data-tour="mcp-server" className={cn("col-span-full border-t border-border first:border-t-0 @[680px]:grid @[680px]:grid-cols-subgrid", !server.enabled && "opacity-65")}>
      <div className="grid grid-cols-1 gap-2 px-4 py-3 @[680px]:col-span-full @[680px]:grid-cols-subgrid @[680px]:items-center">
        <div className="flex min-w-0 items-center gap-2"><ServerIcon type={server.transportType} icon={server.icon} /><span className="truncate font-mono text-sm font-medium">{safeName}</span><Badge variant="secondary">{t("settings.mcpServers.toolCount", { count: server.toolCount })}</Badge></div>
        <div className="min-w-0 space-y-1"><p className="truncate font-mono text-xs text-muted-foreground" title={target}>{target}</p>
          {server.badges && <div className="flex flex-wrap gap-1.5">{server.badges.map((badge) => <Badge key={badge} variant="outline">{badge}</Badge>)}</div>}</div>
        <Tooltip><TooltipTrigger asChild><span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", status.dot)} /><span className="whitespace-nowrap">{label}</span></span></TooltipTrigger><TooltipContent className="max-w-xs [overflow-wrap:anywhere]">{markHiddenCharacters(server.unavailableReason ?? server.lastError ?? label)}</TooltipContent></Tooltip>
        <div className="flex flex-wrap items-center gap-1.5 @[680px]:justify-end">
          {readOnly ? <Tooltip><TooltipTrigger asChild><span tabIndex={0} className="inline-flex rounded-full">{toggle}</span></TooltipTrigger><TooltipContent>{readOnlyTooltip}</TooltipContent></Tooltip> : toggle}
          <Button type="button" variant="outline" size="sm" disabled={busy.probe || readOnly} onClick={onProbe}>{busy.probe ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Zap className="size-3.5" aria-hidden="true" />}{t("settings.mcpServers.test")}</Button>
          <Button type="button" variant="outline" size="sm" disabled={busy.refresh || readOnly} onClick={onRefresh}><RefreshCw className={cn("size-3.5", busy.refresh && "animate-spin")} aria-hidden="true" />{t("settings.mcpServers.refresh")}</Button>
          {canSignIn && server.signIn === "signed-in" && <Button type="button" variant="ghost" size="sm" disabled={busy.signOut} onClick={onSignOut}><LogOut className="size-3.5" aria-hidden="true" />{t("settings.mcpServers.signOut")}</Button>}
          {canSignIn && server.signIn !== "signed-in" && <Button type="button" variant="outline" size="sm" onClick={onSignIn}><LogIn className="size-3.5" aria-hidden="true" />{t("settings.mcpServers.signIn")}</Button>}
          {!readOnly && <><Button type="button" variant="ghost" size="sm" aria-label={t("common.actions.edit")} onClick={onEdit}><Pencil className="size-3.5" aria-hidden="true" /></Button>
          <Button type="button" variant="ghost" size="sm" aria-label={t("common.actions.delete")} onClick={onDelete}><Trash2 className="size-3.5 text-muted-foreground" aria-hidden="true" /></Button></>}
        </div>
      </div>
      <details className="col-span-full px-4 pb-3" onToggle={() => { setOpened(true); }}>
        <summary className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground">{t("settings.mcpServers.toolsSummary", { count: server.toolCount })}</summary>
        {opened && <div className="mt-2"><ToolCatalog server={server} listTools={listTools} hint={toolsHint} renderPolicy={renderPolicy} /></div>}
      </details>
    </div>
  );
}
/** In the catalog the row that adds a server stands in for the empty state; a reader who may not add one gets one line. */
function NoServers({ catalog, readOnly }: { catalog: boolean; readOnly: boolean }) {
  const { t } = useTranslation();
  if (catalog && readOnly) return <p className={settingsDescriptionClass}>{t("settings.mcpServers.emptyTitle")}</p>;
  if (catalog) return null;
  return <SettingsEmptyState icon={Server} title={t("settings.mcpServers.emptyTitle")} description={t("settings.mcpServers.emptyDescription")} />;
}
/** What stands around the server lists: the settings header with its buttons, or a part of the connector catalog whose last row adds a server. */
function ServersFrame({ catalog, readOnlyHint, onDiscover, onImport, onAdd, children }: { catalog: boolean; readOnlyHint: string | undefined; onDiscover: (() => void) | undefined; onImport: () => void; onAdd: () => void; children: ReactNode }) {
  const { t } = useTranslation();
  const hint = readOnlyHint !== undefined && <p className="mt-1 text-xs text-muted-foreground">{readOnlyHint}</p>;
  const buttons = readOnlyHint === undefined && <>
    {onDiscover && <Button type="button" variant="outline" size="sm" onClick={onDiscover}><Search className="size-3.5" aria-hidden="true" />{t("settings.mcpServers.discover")}</Button>}
    <Button type="button" variant="outline" size="sm" onClick={onImport}><FileJson className="size-3.5" aria-hidden="true" />{t("settings.mcpServers.importJson")}</Button>
    <Button type="button" variant={catalog ? "outline" : "default"} size="sm" onClick={onAdd}><Plus className="size-3.5" aria-hidden="true" />{t("settings.mcpServers.addServer")}</Button>
  </>;
  if (catalog) {
    return <CatalogSection icon={Server} title={t("settings.mcpServers.title")} hint={t("settings.mcpServers.catalogHint")}><div className="space-y-3">
      {hint}{children}
      {buttons && <ul><CatalogRow tourId="mcp-add-server" glyph={<Plus />} name={t("settings.mcpServers.ownServer")} description={t("settings.mcpServers.ownServerHint")}>{buttons}</CatalogRow></ul>}
    </div></CatalogSection>;
  }
  return <>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0"><h2 className={settingsPageTitleClass}>{t("settings.mcpServers.title")}</h2><p className={cn("mt-1", settingsDescriptionClass)}>{t("settings.mcpServers.description")}</p>{hint}</div>
      {buttons && <div data-tour="mcp-add-server" className="flex flex-wrap gap-2">{buttons}</div>}
    </div>
    {children}
  </>;
}
/** Settings section for MCP servers. The client decides whether it offers sign-in and agent discovery. */
export function McpServersSettingsSection<Item extends McpServerListItem>({ id = "mcp-servers", className, client, onOpenExternalUrl, catalog = false, formOptions = DESKTOP_MCP_FORM_OPTIONS, readOnly, toolsHint, renderToolPolicy }: McpServersSettingsSectionProps<Item>) {
  const { t } = useTranslation(); const { toast } = useToast(); const qc = useQueryClient();
  const [dialog, setDialog] = useState<DialogState | null>(null); const [dialogError, setDialogError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false); const [discOpen, setDiscOpen] = useState(false);
  const [oauth, setOauth] = useState<{ id: string; name: string; seq: number } | null>(null); const [delTarget, setDelTarget] = useState<Item | null>(null);
  const serversQ = useQuery({ queryKey: SERVERS_KEY, queryFn: () => client.list() }); const servers = serversQ.data ?? [];
  const { get, oauth: oauthClient, discoverAgentServers, listTools } = client;
  const discQ = useQuery({ queryKey: DISCOVERY_KEY, queryFn: discoverAgentServers ? () => discoverAgentServers() : skipToken, enabled: discOpen, staleTime: 30_000 });
  const invalidate = async () => { await Promise.all([SERVERS_KEY, TOOLS_KEY].map((queryKey) => qc.invalidateQueries({ queryKey }))); };
  const nameOf = (sid: string) => markHiddenCharacters(servers.find((s) => s.id === sid)?.name ?? sid);
  const signOutIfNeeded = async (s: Item) => { if (oauthClient && isRemote(s.transportType) && s.signIn === "signed-in" && !(await oauthClient.signOut(s.id)).signedOut) throw new Error(t("settings.mcpServers.signOutFailed")); };
  const saveM = useServerAction(async ({ server, name, data, urlChanged }: McpServerDialogSavePayload) => {
    if (!server) return client.create({ name, ...data });
    const saved = servers.find((s) => s.id === server.id);
    if (!saved) throw new Error(t("settings.mcpServers.actionFailed"));
    if (urlChanged) await signOutIfNeeded(saved);
    return client.update(saved, data, server.revision);
  }, (r) => ({ title: t("settings.mcpServers.toasts.saved", { name: markHiddenCharacters(r.name) }) }), { onDone: () => { setDialog(null); setDialogError(null); }, onError: setDialogError });
  const toggleM = useServerAction(({ sid, enabled }: { sid: string; enabled: boolean }) => client.toggleEnabled(sid, enabled),
    (r, { enabled }) => ({ title: t(enabled ? "settings.mcpServers.toasts.enabled" : "settings.mcpServers.toasts.disabled", { name: markHiddenCharacters(r.name) }) }));
  const probeM = useServerAction((sid: string) => client.probe(sid), (r, sid) => {
    if (r.status !== "connected") return { title: t("settings.mcpServers.toasts.probeFailed", { name: nameOf(sid) }), description: markHiddenCharacters(r.error ?? r.status), variant: "destructive" };
    return { title: t("settings.mcpServers.toasts.probeOk", { name: nameOf(sid), count: r.toolCount, latencyMs: r.latencyMs ?? 0 }) };
  });
  const refreshM = useServerAction((sid: string) => client.refreshTools(sid), (r, sid) => ({ title: t("settings.mcpServers.toasts.toolsSynced", { name: nameOf(sid), count: r.toolCount }) }));
  const signOutM = useServerAction(signOutIfNeeded, (_r, s) => ({ title: t("settings.mcpServers.toasts.signedOut", { name: markHiddenCharacters(s.name) }) }));
  const deleteM = useServerAction(async (s: Item) => { await signOutIfNeeded(s); if (!(await client.delete(s.id)).deleted) { throw new Error(t("settings.mcpServers.actionFailed")); } },
    (_r, s) => ({ title: t("settings.mcpServers.toasts.deleted", { name: markHiddenCharacters(s.name) }) }));
  const importM = useServerAction((v: { rawJson: string; enableImported: boolean }) => client.importJson(v), (o) => {
    const names = o.valuesToEnter.map((v) => markHiddenCharacters(`${v.server}.${v.name}`)).join(", ");
    const skipped = o.skipped.slice(0, 3).map((s) => markHiddenCharacters(`${s.name}: ${s.reason}`)); if (o.skipped.length > 3) skipped.push("…");
    return { title: t("settings.mcpServers.toasts.imported", { count: o.imported.length, skipped: o.skipped.length }), description: [...skipped, ...(names ? [t("settings.mcpServers.secretsStrippedHint", { names })] : [])].join(" · ") || undefined, variant: skipped.length > 0 ? "destructive" : "default" };
  }, { onDone: () => { setImportOpen(false); }, onError: () => undefined });
  const editM = useMutation({
    mutationFn: async (s: Item) => { const server = s.details ?? (await get?.(s.id)); if (!server) { throw new Error(t("settings.mcpServers.actionFailed")); } return server; },
    onSuccess: (server) => { setDialogError(null); setDialog({ mode: "edit", server }); },
    onError: (err) => { toast({ title: t("settings.mcpServers.actionFailed"), description: errText(err, t("settings.mcpServers.actionFailed")), variant: "destructive" }); },
  });
  const openSignIn = (s: McpServerListItem) => { setOauth((c) => ({ id: s.id, name: s.name, seq: (c?.seq ?? 0) + 1 })); };
  const attention = servers.filter(needsAttention);
  let body: ReactNode;
  if (serversQ.isLoading) { body = <div className="rounded-lg border border-border bg-card px-4 py-6 text-sm text-muted-foreground">{t("settings.mcpServers.loading")}</div>; }
  else if (serversQ.isLoadingError) { body = <FetchErrorState title={t("settings.mcpServers.loadFailed")} error={serversQ.error} onRetry={() => { void serversQ.refetch(); }} />; }
  else if (servers.length === 0) { body = <NoServers catalog={catalog} readOnly={readOnly !== undefined} />; }
  else {
    body = <div className="@container overflow-hidden rounded-lg border border-border bg-card"><div className="grid grid-cols-1 @[680px]:grid-cols-[minmax(11rem,1.2fr)_minmax(10rem,1.5fr)_auto_auto]">
      <div className="hidden border-b border-border bg-muted/40 px-4 py-2 text-xs font-medium text-muted-foreground @[680px]:col-span-full @[680px]:grid @[680px]:grid-cols-subgrid"><span>{t("settings.mcpServers.colServer")}</span><span>{t("settings.mcpServers.colTarget")}</span><span>{t("settings.mcpServers.colStatus")}</span><span className="text-right">{t("settings.mcpServers.colActions")}</span></div>
      {servers.map((s) => <ServerRow key={s.id} server={s} listTools={listTools} hasSignIn={oauthClient !== undefined} busy={{ probe: probeM.isPending && probeM.variables === s.id, refresh: refreshM.isPending && refreshM.variables === s.id, toggle: toggleM.isPending && toggleM.variables?.sid === s.id, signOut: signOutM.isPending && signOutM.variables.id === s.id }} readOnlyTooltip={readOnly?.tooltip} toolsHint={toolsHint} renderPolicy={renderToolPolicy && ((tool) => renderToolPolicy(s, tool, invalidate))} onToggle={(enabled) => { toggleM.mutate({ sid: s.id, enabled }); }} onProbe={() => { probeM.mutate(s.id); }} onRefresh={() => { refreshM.mutate(s.id); }} onSignIn={() => { openSignIn(s); }} onSignOut={() => { signOutM.mutate(s); }} onEdit={() => { editM.mutate(s); }} onDelete={() => { setDelTarget(s); }} />)}
    </div></div>;
  }
  return (
    <TooltipProvider><section id={id} data-tour="mcp-servers" className={cn("space-y-4", className)}>
      <ServersFrame catalog={catalog} readOnlyHint={readOnly?.hint} onDiscover={discoverAgentServers && (() => { if (discOpen) { void discQ.refetch(); } else { setDiscOpen(true); } })} onImport={() => { importM.reset(); setImportOpen(true); }} onAdd={() => { setDialogError(null); setDialog({ mode: "create" }); }}>
      {attention.length > 0 && <div className="space-y-2 rounded-lg border border-[hsl(var(--warning)/0.35)] bg-[hsl(var(--warning)/0.06)] p-3">
        <div className="flex items-center gap-2 text-sm font-medium"><AlertTriangle className="size-4 text-[hsl(var(--warning-text))]" aria-hidden="true" /><h3>{t("settings.mcpServers.attentionTitle")}</h3></div>
        {attention.map((s) => <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2">
          <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium">{markHiddenCharacters(s.name)}</p><p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{markHiddenCharacters(s.unavailableReason ?? s.lastError ?? t(statusMeta(s).key))}</p></div>
          {!readOnly && <div className="flex shrink-0 gap-1.5">{oauthClient && isRemote(s.transportType) && (s.signIn === "signed-out" || s.status === "auth_required") && <Button type="button" size="sm" onClick={() => { openSignIn(s); }}><LogIn className="size-3.5" aria-hidden="true" />{t("settings.mcpServers.signIn")}</Button>}<Button type="button" variant="outline" size="sm" disabled={probeM.isPending && probeM.variables === s.id} onClick={() => { probeM.mutate(s.id); }}>{t("settings.mcpServers.test")}</Button><Button type="button" variant="ghost" size="sm" onClick={() => { setDelTarget(s); }}>{t("common.actions.remove")}</Button></div>}
        </div>)}
      </div>}
      {body}
      {discoverAgentServers && !readOnly && <div className="overflow-hidden rounded-lg border border-border bg-card">
        <button type="button" aria-expanded={discOpen} onClick={() => { setDiscOpen((c) => !c); }} className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left hover:bg-accent/50">
          <span className="flex items-center gap-2 text-sm font-medium"><Search className="size-4 text-muted-foreground" aria-hidden="true" />{t("settings.mcpServers.discoveryTitle")}{!discQ.isFetching && (discQ.data?.length ?? 0) > 0 && <Badge variant="secondary">{discQ.data?.length}</Badge>}</span>
          <ChevronDown className={cn("size-4 text-muted-foreground transition-transform", discOpen && "rotate-180")} aria-hidden="true" />
        </button>
        {discOpen && <div className="divide-y divide-border border-t border-border">
          {discQ.isFetching && <div className="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" aria-hidden="true" />{t("settings.mcpServers.loading")}</div>}
          {!discQ.isFetching && discQ.isError && <div className="px-4 py-3"><FetchErrorState title={t("settings.mcpServers.discoveryFailed")} error={discQ.error} onRetry={() => { void discQ.refetch(); }} /></div>}
          {!discQ.isFetching && !discQ.isError && (discQ.data?.length ?? 0) === 0 && <p className="px-4 py-3 text-xs text-muted-foreground">{t("settings.mcpServers.discoveryEmpty")}</p>}
          {!discQ.isFetching && !discQ.isError && (discQ.data ?? []).map((d) => <div key={d.fingerprint} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5"><ServerIcon type={d.transport} /><span className="font-mono text-sm font-medium">{markHiddenCharacters(d.name)}</span>{d.sources.map((src) => <Badge key={`${src.agent}:${src.filePath}:${src.serverName}`} variant="secondary">{`${t(AGENT_KEY[src.agent])} · ${shortPath(src.filePath)}`}</Badge>)}{d.valuesToEnter.length > 0 && <Badge variant="warning">{t("settings.mcpServers.secretsStripped", { count: d.valuesToEnter.length })}</Badge>}</div>
              <p className="truncate font-mono text-xs text-muted-foreground">{markHiddenCharacters(d.transport === "stdio" ? [d.command ?? "", ...(d.args ?? [])].filter(Boolean).join(" ") : (d.url ?? ""))}</p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => { setDialogError(null); setDialog({ mode: "import", initialConfig: discoveredToConfig(d), valuesToEnterHint: d.valuesToEnter.map((v) => `${v.kind}:${v.key}`) }); }}>{t("common.actions.import")}</Button>
          </div>)}
        </div>}
      </div>}
      </ServersFrame>
      <McpServerDialog open={dialog !== null} mode={dialog?.mode ?? "create"} server={dialog?.server} initialConfig={dialog?.initialConfig} options={formOptions} valuesToEnterHint={dialog?.valuesToEnterHint} isSaving={saveM.isPending} errorMessage={dialogError} onClose={() => { setDialog(null); setDialogError(null); }} onSave={(p) => { saveM.mutate(p); }} />
      <Dialog open={importOpen} onOpenChange={(n) => { if (!n && !importM.isPending) setImportOpen(false); }}><DialogContent className="sm:max-w-xl">{importOpen && <ImportJsonBody parse={formOptions.parseJsonImport} failure={importM.isError ? errText(importM.error, t("settings.mcpServers.actionFailed")) : null} isPending={importM.isPending} onClose={() => { setImportOpen(false); }} onImport={(v) => { importM.mutate(v); }} />}</DialogContent></Dialog>
      <Dialog open={oauth !== null} onOpenChange={(n) => { if (!n) setOauth(null); }}><DialogContent className="sm:max-w-lg">{oauth !== null && oauthClient && <OAuthDialogBody key={`${oauth.id}:${String(oauth.seq)}`} id={oauth.id} name={oauth.name} client={oauthClient} onOpenExternalUrl={onOpenExternalUrl} onSignedIn={() => { const name = markHiddenCharacters(oauth.name); setOauth(null); toast({ title: t("settings.mcpServers.toasts.signedIn", { name }) }); void invalidate(); }} onClose={() => { setOauth(null); }} />}</DialogContent></Dialog>
      {delTarget !== null && <ConfirmDialog title={t("settings.mcpServers.deleteTitle", { name: markHiddenCharacters(delTarget.name) })} description={t("settings.mcpServers.deleteDescription")} action={t("common.actions.delete")} onConfirm={() => { deleteM.mutate(delTarget, { onSettled: () => { setDelTarget(null); } }); }} onClose={() => { setDelTarget(null); }} />}
    </section></TooltipProvider>
  );
}
