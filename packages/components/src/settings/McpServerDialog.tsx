import { useState, type ClipboardEvent, type FormEvent, type ReactNode } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { DEFAULT_MCP_TOOL_POLICY, isSecretMcpHeader, looksLikeMcpSecret, mcpServerNameSchema, type McpServerConfig, type McpServerOAuth, type McpServerVariable, type McpTransportType } from "@bitsentry-ce/core/features/mcp";
import { useTranslation } from "@bitsentry-ce/i18n";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsSwitch } from "./SettingsMasterDetail";
import type { McpAuthMode, McpServerAuthInput, McpServerDetails, McpServerFormOptions, McpServerSaveInput } from "./mcp-servers-client";

type Translate = ReturnType<typeof useTranslation>["t"];
const MIN_TIMEOUT = 1_000; const DEFAULT_MAX_TIMEOUT = 300_000; const DEFAULT_TIMEOUT = 30_000;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const OAUTH_MODES = ["automatic", "manual"] as const;
const OAUTH_URLS = ["issuer", "authorizationEndpoint", "tokenEndpoint"] as const;
const TITLE_KEY = { create: "settings.mcpServers.form.addTitle", edit: "settings.mcpServers.form.editTitle", import: "settings.mcpServers.form.importTitle" };

interface VarRow { id: string; name: string; value: string; sensitive: boolean; valueRedacted: boolean; storedAs?: { server: string; variable: string } }
interface OAuthDraft { mode: (typeof OAUTH_MODES)[number]; clientId: string; clientSecret: string; secretRedacted: boolean; secretStoredAs?: { server: string }; issuer: string; authorizationEndpoint: string; tokenEndpoint: string; scopes: string[] }
interface Draft { name: string; enabled: boolean; eager: boolean; transportType: McpTransportType; command: string; args: string[]; cwd: string; env: VarRow[]; url: string; headers: VarRow[]; authMode: McpAuthMode; secret: string; clearSecret: boolean; oauth: OAuthDraft; toolPolicy: McpServerConfig["toolPolicy"]; trustReadOnlyHints: boolean; timeoutMs: string }
/** Submitted save payload produced by {@link McpServerDialog}; `server` is set when it changes a saved server. */
export interface McpServerDialogSavePayload { server?: McpServerDetails; name: string; data: Omit<McpServerSaveInput, "name">; urlChanged: boolean }
/** Props for {@link McpServerDialog}. */
export interface McpServerDialogProps { open: boolean; mode: "create" | "edit" | "import"; server?: McpServerDetails; initialConfig?: McpServerConfig; options: McpServerFormOptions; valuesToEnterHint?: string[]; isSaving?: boolean; errorMessage?: string | null; onClose: () => void; onSave: (payload: McpServerDialogSavePayload) => void }

let rowSeq = 0;
const nextId = () => `mcp-var-${String(++rowSeq)}`;
const toVarRow = (v: McpServerVariable): VarRow => ({ id: nextId(), name: v.name, value: v.value, sensitive: v.sensitive, valueRedacted: v.valueRedacted === true, ...(v.storedAs !== undefined ? { storedAs: v.storedAs } : {}) });
const isSecretLocked = (name: string, value: string, isHeader: boolean) =>
  isSecretMcpHeader(name) || (isHeader && (/auth/i.test(name) || looksLikeMcpSecret(value)));
const createDraft = (src: McpServerDetails | McpServerConfig | undefined, options: McpServerFormOptions): Draft => {
  const tr = src?.transport; const stdio = tr?.type === "stdio" ? tr : undefined; const remote = tr && tr.type !== "stdio" ? tr : undefined;
  const oa = remote?.oauth;
  return {
    name: src?.name ?? "", enabled: src?.enabled ?? true, eager: src?.eager ?? false, transportType: tr?.type ?? options.transports[0] ?? "http",
    command: stdio?.command ?? "", args: stdio ? [...stdio.args] : [], cwd: stdio?.cwd ?? "", env: stdio ? stdio.env.map(toVarRow) : [],
    url: remote?.url ?? "", headers: remote ? remote.headers.map(toVarRow) : [],
    authMode: (src && "authMode" in src ? src.authMode : undefined) ?? "none", secret: "", clearSecret: false,
    oauth: {
      mode: oa ? "manual" : "automatic", clientId: oa?.clientId ?? "", clientSecret: oa?.clientSecret?.value ?? "", secretRedacted: oa?.clientSecret?.valueRedacted === true, secretStoredAs: oa?.clientSecret?.storedAs,
      issuer: oa?.issuer ?? "", authorizationEndpoint: oa?.authorizationEndpoint ?? "", tokenEndpoint: oa?.tokenEndpoint ?? "", scopes: oa?.scopes ?? [],
    },
    toolPolicy: src?.toolPolicy ?? DEFAULT_MCP_TOOL_POLICY,
    trustReadOnlyHints: src?.trustReadOnlyHints ?? false, timeoutMs: String(src?.timeoutMs ?? DEFAULT_TIMEOUT),
  };
};
const urlDiffers = (initial: string, next: string) => {
  if (initial.trim() === next.trim()) return false;
  try { return new URL(initial.trim()).href !== new URL(next.trim()).href; } catch { return true; }
};
const dupNames = (rows: readonly VarRow[], ci: boolean) => {
  const seen = new Set<string>(); const dups = new Set<string>();
  for (const row of rows) {
    const trimmed = row.name.trim(); if (!trimmed) continue;
    const key = ci ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) dups.add(trimmed);
    seen.add(key);
  }
  return [...dups];
};
const parseTimeout = (raw: string, max: number) => {
  const n = /^\d+$/.test(raw.trim()) ? Number(raw) : 0; return n >= MIN_TIMEOUT && n <= max ? n : null;
};
const validateRemote = (d: Draft, options: McpServerFormOptions, t: Translate): string | null => {
  if (!options.isValidUrl(d.url.trim())) return t("settings.mcpServers.validation.url");
  const dup = dupNames(d.headers, true); if (dup.length > 0) return t("settings.mcpServers.validation.duplicate", { names: dup.join(", ") });
  if (d.headers.some((h) => (h.name.trim() || h.value) && !HEADER_NAME_RE.test(h.name.trim()))) return t("settings.mcpServers.validation.header");
  const badUrl = (u: string) => u.trim().length > 0 && !URL.canParse(u.trim());
  if (d.oauth.mode === "manual" && (!d.oauth.clientId.trim() || OAUTH_URLS.some((key) => badUrl(d.oauth[key])))) return t("settings.mcpServers.validation.oauth");
  return null;
};
const validateDraft = (d: Draft, mode: McpServerDialogProps["mode"], options: McpServerFormOptions, t: Translate): string | null => {
  if (mode !== "edit" && !mcpServerNameSchema.safeParse(d.name).success) return t("settings.mcpServers.validation.name");
  if (d.transportType === "stdio") {
    if (!d.command.trim()) return t("settings.mcpServers.validation.command");
    const dup = dupNames(d.env, false); if (dup.length > 0) return t("settings.mcpServers.validation.duplicate", { names: dup.join(", ") });
  } else { const remoteErr = validateRemote(d, options, t); if (remoteErr !== null) return remoteErr; }
  const max = options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT;
  return parseTimeout(d.timeoutMs, max) === null ? t("settings.mcpServers.validation.timeout", { min: MIN_TIMEOUT, max }) : null;
};
const buildVars = (rows: readonly VarRow[], clearRedacted: boolean, isHeader: boolean): McpServerVariable[] => rows.flatMap((row) => {
  const name = row.name.trim(); if (!name) return [];
  const sensitive = row.sensitive || isSecretLocked(name, row.value, isHeader);
  const keep = !clearRedacted && sensitive && row.valueRedacted && row.value === "";
  const storedAs = clearRedacted ? undefined : row.storedAs;
  return [{ name, value: keep ? "" : row.value, sensitive, ...(keep ? { valueRedacted: true } : {}), ...(storedAs ? { storedAs } : {}) }];
});
const buildOAuth = ({ mode, clientId, clientSecret, secretRedacted, secretStoredAs, scopes, ...urls }: OAuthDraft, clearRedacted: boolean): McpServerOAuth | undefined => {
  if (mode !== "manual") return undefined;
  const keep = !clearRedacted && secretRedacted && clientSecret === "";
  const oauth: McpServerOAuth = { clientId: clientId.trim() };
  for (const key of OAUTH_URLS) if (urls[key].trim()) oauth[key] = urls[key].trim();
  if (scopes.length > 0) oauth.scopes = scopes;
  if (clientSecret || keep) oauth.clientSecret = { value: clientSecret, sensitive: true, ...(keep && { valueRedacted: true }), ...(!clearRedacted && secretStoredAs && { storedAs: secretStoredAs }) };
  return oauth;
};
const buildAuth = (d: Draft, urlChanged: boolean): McpServerAuthInput => {
  const mode = d.authMode; const secret = d.secret.trim();
  if (mode === "none" || mode === "headers") return { mode };
  if (secret && !d.clearSecret) return { mode, secret };
  return d.clearSecret || urlChanged ? { mode, secret: null } : { mode };
};
const splitPaste = (cur: string, start: number, end: number, text: string): string[] | null => {
  if (!/[\r\n]/.test(text)) return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean); if (lines.length === 0) return [];
  const pre = cur.slice(0, start); const suf = cur.slice(end);
  return lines.length === 1 ? [`${pre}${lines[0]}${suf}`] : [`${pre}${lines[0]}`, ...lines.slice(1, -1), `${lines[lines.length - 1]}${suf}`];
};
const Field = ({ id, label, children }: { id: string; label: string; children: ReactNode }) => <div className="space-y-1"><Label htmlFor={id}>{label}</Label>{children}</div>;
function OptionSelect<T extends string>({ id, label, value, options, prefix, disabled, onChange }: { id: string; label: string; value: T; options: readonly T[]; prefix: string; disabled: boolean; onChange: (value: T) => void }) {
  const { t } = useTranslation();
  return <Field id={id} label={label}><Select value={value} disabled={disabled} onValueChange={(v) => { const picked = options.find((o) => o === v); if (picked !== undefined) onChange(picked); }}><SelectTrigger id={id}><SelectValue /></SelectTrigger><SelectContent>{options.map((o) => <SelectItem key={o} value={o}>{t(`settings.mcpServers.${prefix}.${o}`)}</SelectItem>)}</SelectContent></Select></Field>;
}
function StoredTokenFields({ draft, modes, hasSecret, disabled, onChange }: { draft: Draft; modes: readonly McpAuthMode[]; hasSecret: boolean; disabled: boolean; onChange: (patch: Partial<Draft>) => void }) {
  const { t } = useTranslation();
  const placeholder = hasSecret && !draft.clearSecret ? "settings.mcpServers.form.savedSecret" : "settings.mcpServers.form.secretPlaceholder";
  return <div className="space-y-2 rounded-md border border-border p-3">
    <OptionSelect id="mcp-auth" label={t("settings.mcpServers.form.authType")} value={draft.authMode} options={modes} prefix="auth" disabled={disabled} onChange={(authMode) => { onChange({ authMode, clearSecret: false }); }} />
    {(draft.authMode === "bearer" || draft.authMode === "oauth2") && <>
      <Field id="mcp-token" label={t("settings.mcpServers.form.authSecret")}><Input id="mcp-token" type="password" value={draft.secret} disabled={disabled || draft.clearSecret} autoComplete="new-password" placeholder={t(placeholder)} className="font-mono text-xs" onChange={(e) => { onChange({ secret: e.target.value }); }} /></Field>
      {hasSecret && <label className="flex items-center gap-1.5 text-xs text-muted-foreground"><input type="checkbox" checked={draft.clearSecret} disabled={disabled} onChange={(e) => { onChange({ clearSecret: e.target.checked, secret: "" }); }} />{t("settings.mcpServers.form.clearSecret")}</label>}
    </>}
  </div>;
}
function OAuthFields({ oauth, disabled, onChange }: { oauth: OAuthDraft; disabled: boolean; onChange: (oauth: OAuthDraft) => void }) {
  const { t } = useTranslation();
  return <div className="space-y-2 rounded-md border border-border p-3">
    <OptionSelect id="mcp-oauth-mode" label={t("settings.mcpServers.form.oauthMode")} value={oauth.mode} options={OAUTH_MODES} prefix="form.oauth" disabled={disabled} onChange={(mode) => { onChange({ ...oauth, mode }); }} />
    {oauth.mode === "manual" && <div className="grid gap-2 sm:grid-cols-2">{(["clientId", "clientSecret", ...OAUTH_URLS] as const).map((key) => {
      const isSecret = key === "clientSecret"; const id = `mcp-oauth-${key}`;
      return <Field key={key} id={id} label={t(`settings.mcpServers.form.${key}`)}><Input id={id} type={isSecret ? "password" : "text"} value={oauth[key]} disabled={disabled} autoComplete="off" placeholder={isSecret && oauth.secretRedacted ? t("settings.mcpServers.form.savedSecret") : ""} className="font-mono text-xs" onChange={({ target: { value } }) => { onChange({ ...oauth, [key]: value, secretRedacted: oauth.secretRedacted && !(isSecret && value) }); }} /></Field>;
    })}</div>}
  </div>;
}
function VarRows({ title, rows, disabled, isHeader, onChange }: { title: string; rows: readonly VarRow[]; disabled: boolean; isHeader: boolean; onChange: (next: VarRow[]) => void }) {
  const { t } = useTranslation();
  const dups = new Set(dupNames(rows, isHeader).map((n) => (isHeader ? n.toLowerCase() : n)));
  const patch = (id: string, p: Partial<VarRow>) => { onChange(rows.map((r) => (r.id === id ? { ...r, ...p } : r))); };
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2"><span className="text-xs font-medium">{title}</span><Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => { onChange([...rows, { id: nextId(), name: "", value: "", sensitive: isHeader, valueRedacted: false }]); }}><Plus className="size-3.5" aria-hidden="true" />{t("settings.mcpServers.form.addRow")}</Button></div>
      {rows.map((row) => {
        const locked = isSecretLocked(row.name, row.value, isHeader); const sensitive = row.sensitive || locked;
        const dup = row.name.trim().length > 0 && dups.has(isHeader ? row.name.trim().toLowerCase() : row.name.trim());
        return <div key={row.id} className="grid grid-cols-1 gap-2 rounded-md border border-border p-2 sm:grid-cols-[1fr_1.2fr_auto_auto] sm:items-center">
          <Input value={row.name} disabled={disabled} aria-invalid={dup} aria-label={title} placeholder={isHeader ? t("settings.mcpServers.form.headerNameExample") : "API_TOKEN"} className="font-mono text-xs" onChange={(e) => { patch(row.id, { name: e.target.value }); }} />
          <Input type={sensitive ? "password" : "text"} value={row.value} disabled={disabled} autoComplete="off" placeholder={sensitive && row.valueRedacted ? t("settings.mcpServers.form.savedSecret") : t("settings.mcpServers.form.varExample")} className="font-mono text-xs" onChange={(e) => { patch(row.id, { value: e.target.value, valueRedacted: e.target.value.length > 0 ? false : row.valueRedacted }); }} />
          <label className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground"><input type="checkbox" checked={sensitive} disabled={disabled || locked} onChange={(e) => { patch(row.id, { sensitive: e.target.checked, valueRedacted: e.target.checked ? row.valueRedacted : false }); }} />{t("settings.mcpServers.form.secret")}</label>
          <Button type="button" variant="ghost" size="sm" disabled={disabled} aria-label={t("common.actions.remove")} onClick={() => { onChange(rows.filter((r) => r.id !== row.id)); }}><Trash2 className="size-3.5 text-muted-foreground" aria-hidden="true" /></Button>
        </div>;
      })}
      <p className="text-xs text-muted-foreground">{t("settings.mcpServers.form.varHint")}</p>
    </div>
  );
}
function ArgRows({ values, disabled, onChange }: { values: readonly string[]; disabled: boolean; onChange: (next: string[]) => void }) {
  const { t } = useTranslation();
  const handlePaste = (e: ClipboardEvent<HTMLInputElement>, i: number) => {
    const cur = values[i] ?? ""; const rep = splitPaste(cur, e.currentTarget.selectionStart ?? cur.length, e.currentTarget.selectionEnd ?? cur.length, e.clipboardData.getData("text"));
    if (rep === null) return;
    e.preventDefault(); if (rep.length > 0) onChange([...values.slice(0, i), ...rep, ...values.slice(i + 1)]);
  };
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2"><span className="text-xs font-medium">{t("settings.mcpServers.form.args")}</span><Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => { onChange([...values, ""]); }}><Plus className="size-3.5" aria-hidden="true" />{t("settings.mcpServers.form.addRow")}</Button></div>
      {values.map((val, i) => <div key={`arg-${String(i)}`} className="flex items-center gap-2"><Input value={val} disabled={disabled} aria-label={`${t("settings.mcpServers.form.args")} ${String(i + 1)}`} className="font-mono text-xs" onPaste={(e) => { handlePaste(e, i); }} onChange={(e) => { const next = [...values]; next[i] = e.target.value; onChange(next); }} /><Button type="button" variant="ghost" size="sm" disabled={disabled} aria-label={t("common.actions.remove")} onClick={() => { onChange(values.filter((_, idx) => idx !== i)); }}><Trash2 className="size-3.5 text-muted-foreground" aria-hidden="true" /></Button></div>)}
      <p className="text-xs text-muted-foreground">{t("settings.mcpServers.form.argsHint")}</p>
    </div>
  );
}
function DialogForm({ mode, server, initialConfig, options, valuesToEnterHint = [], isSaving = false, errorMessage = null, onClose, onSave }: Omit<McpServerDialogProps, "open">) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Draft>(() => createDraft(server ?? initialConfig, options));
  const [validationError, setValidationError] = useState<string | null>(null);
  const saved = server?.transport.type === "stdio" ? undefined : server?.transport;
  const urlChanged = saved !== undefined && (saved.type !== draft.transportType || urlDiffers(saved.url, draft.url));
  const patch = (p: Partial<Draft>) => { setDraft((cur) => ({ ...cur, ...p })); if (validationError !== null) setValidationError(null); };
  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const err = validateDraft(draft, mode, options, t); if (err !== null) { setValidationError(err); return; }
    let transport: McpServerConfig["transport"];
    if (draft.transportType === "stdio") {
      transport = { type: "stdio", command: draft.command.trim(), args: [...draft.args], env: buildVars(draft.env, false, false), ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}) };
    } else {
      const oauth = buildOAuth(draft.oauth, urlChanged);
      transport = { type: draft.transportType, url: draft.url.trim(), headers: buildVars(draft.headers, urlChanged, true), ...(oauth ? { oauth } : {}) };
    }
    const shared = { enabled: draft.enabled, eager: draft.eager, transport, toolPolicy: draft.toolPolicy, trustReadOnlyHints: draft.trustReadOnlyHints, timeoutMs: Number(draft.timeoutMs) };
    const auth = options.authModes && draft.transportType !== "stdio" ? { auth: buildAuth(draft, urlChanged) } : {};
    onSave({ server, name: draft.name.trim(), data: { ...shared, ...auth }, urlChanged });
  }
  const shownError = validationError ?? errorMessage;
  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <DialogHeader><DialogTitle>{t(TITLE_KEY[mode])}</DialogTitle><DialogDescription>{t("settings.mcpServers.form.description")}</DialogDescription></DialogHeader>
      {valuesToEnterHint.length > 0 && <Alert variant="warning"><AlertDescription className="[overflow-wrap:anywhere]">{t("settings.mcpServers.secretsStrippedHint", { names: valuesToEnterHint.map((n) => markHiddenCharacters(n)).join(", ") })}</AlertDescription></Alert>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="mcp-name" label={t("settings.mcpServers.form.name")}><Input id="mcp-name" value={draft.name} disabled={isSaving || mode === "edit"} className="font-mono text-xs" onChange={(e) => { patch({ name: e.target.value }); }} /><p className="text-xs text-muted-foreground">{t("settings.mcpServers.form.nameHint")}</p></Field>
        <OptionSelect id="mcp-transport" label={t("settings.mcpServers.form.transport")} value={draft.transportType} options={options.transports} prefix="transport" disabled={isSaving || (mode === "edit" && !options.canChangeTransport)} onChange={(transportType) => { patch({ transportType }); }} />
      </div>
      {draft.transportType === "stdio" && <div className="space-y-3">
        <Field id="mcp-cmd" label={t("settings.mcpServers.form.command")}><Input id="mcp-cmd" value={draft.command} disabled={isSaving} placeholder="npx" className="font-mono text-xs" onChange={(e) => { patch({ command: e.target.value }); }} /></Field>
        <ArgRows values={draft.args} disabled={isSaving} onChange={(args) => { patch({ args }); }} />
        <Field id="mcp-cwd" label={t("settings.mcpServers.form.cwd")}><Input id="mcp-cwd" value={draft.cwd} disabled={isSaving} className="font-mono text-xs" onChange={(e) => { patch({ cwd: e.target.value }); }} /></Field>
        <div className="flex items-center justify-between rounded-md border border-border p-2.5"><Label htmlFor="mcp-eager">{t("settings.mcpServers.form.eager")}</Label><SettingsSwitch id="mcp-eager" checked={draft.eager} disabled={isSaving} label={t("settings.mcpServers.form.eager")} onCheckedChange={(eager) => { patch({ eager }); }} /></div>
        <VarRows title={t("settings.mcpServers.form.envVars")} rows={draft.env} disabled={isSaving} isHeader={false} onChange={(env) => { patch({ env }); }} />
      </div>}
      {draft.transportType !== "stdio" && <div className="space-y-3">
        <Field id="mcp-url" label={t("settings.mcpServers.form.url")}><Input id="mcp-url" value={draft.url} disabled={isSaving} placeholder="https://mcp.example.com" className="font-mono text-xs" onChange={(e) => { patch({ url: e.target.value }); }} /></Field>
        {urlChanged && <Alert variant="warning"><AlertDescription>{t("settings.mcpServers.form.urlChanged")}</AlertDescription></Alert>}
        <VarRows title={t("settings.mcpServers.form.headers")} rows={draft.headers} disabled={isSaving} isHeader onChange={(headers) => { patch({ headers }); }} />
        {options.authModes && <StoredTokenFields draft={draft} modes={options.authModes} hasSecret={server?.hasSecret === true && !urlChanged} disabled={isSaving} onChange={patch} />}
        {!options.authModes && <OAuthFields oauth={draft.oauth} disabled={isSaving} onChange={(oauth) => { patch({ oauth }); }} />}
      </div>}
      <div className="space-y-3 border-t border-border pt-3">
        <div className="grid gap-2 sm:grid-cols-3"><OptionSelect id="mcp-read" label={t("settings.mcpServers.form.readMode")} value={draft.toolPolicy.defaultReadMode} options={options.readModes} prefix="policy" disabled={isSaving} onChange={(defaultReadMode) => { patch({ toolPolicy: { ...draft.toolPolicy, defaultReadMode } }); }} /><OptionSelect id="mcp-write" label={t("settings.mcpServers.form.writeMode")} value={draft.toolPolicy.defaultWriteMode} options={options.writeModes} prefix="policy" disabled={isSaving} onChange={(defaultWriteMode) => { patch({ toolPolicy: { ...draft.toolPolicy, defaultWriteMode } }); }} /><Field id="mcp-timeout" label={t("settings.mcpServers.form.timeoutMs")}><Input id="mcp-timeout" type="number" min={MIN_TIMEOUT} max={options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT} step={1000} value={draft.timeoutMs} disabled={isSaving} onChange={(e) => { patch({ timeoutMs: e.target.value }); }} /></Field></div>
        <div className="space-y-2 rounded-md border border-border p-2.5"><div className="flex items-center justify-between gap-3"><Label htmlFor="mcp-hints">{t("settings.mcpServers.form.trustHints")}</Label><SettingsSwitch id="mcp-hints" checked={draft.trustReadOnlyHints} disabled={isSaving} label={t("settings.mcpServers.form.trustHints")} onCheckedChange={(trustReadOnlyHints) => { patch({ trustReadOnlyHints }); }} /></div>{draft.trustReadOnlyHints && <Alert variant="warning"><AlertDescription>{t("settings.mcpServers.form.trustHintsWarning")}</AlertDescription></Alert>}</div>
      </div>
      {shownError !== null && <Alert variant="destructive"><AlertDescription className="[overflow-wrap:anywhere]">{markHiddenCharacters(shownError)}</AlertDescription></Alert>}
      <DialogFooter><Button type="button" variant="outline" disabled={isSaving} onClick={onClose}>{t("common.actions.cancel")}</Button><Button type="submit" disabled={isSaving}>{isSaving && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t(mode === "edit" ? "common.actions.saveChanges" : "common.actions.save")}</Button></DialogFooter>
    </form>
  );
}
/** Modal dialog for adding, editing, or importing an MCP server configuration. */
export function McpServerDialog(props: McpServerDialogProps) {
  const key = [props.mode, props.server?.id ?? "", String(props.server?.revision ?? 0), props.initialConfig?.name ?? ""].join(":");
  return <Dialog open={props.open} onOpenChange={(next) => { if (!next && props.isSaving !== true) props.onClose(); }}><DialogContent className="sm:max-w-2xl">{props.open && <DialogForm key={key} {...props} />}</DialogContent></Dialog>;
}
