import type { JsonObject } from '../json.types'
import type { ReactNode } from "react";
import { useMemo, useState } from "react";
import { Download, Pencil, Puzzle, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { getErrorMessage } from "@bitsentry-ce/core/shared/errors";
import { getCurrentLocale, useTranslation } from "@bitsentry-ce/i18n";
import { Button } from "../ui/button";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import {
  useCreateErrorSource,
  useDeleteErrorSource,
  useErrorSources,
  useConnectors,
  useSyncErrorSource,
  useSystemSettings,
  useUpdateErrorSource,
  useUpdateSystemSettings,
} from "../services/hooks";
import type {
  CreateErrorSourceInput,
  ErrorSourceRow,
  LogLevelThreshold,
  ConnectorDataSourceSetupField,
  ConnectorDescriptor,
} from "../services/contracts";
import { FetchErrorState } from "../runbook/results/ResultsStates";
import { SettingsEmptyState } from "../settings/SettingsEmptyState";
import { settingsDescriptionClass, settingsPageTitleClass } from "../settings/SettingsRow";
import { ProviderIcon, type ProviderIconKind } from "./icons";
import { DamagedConnectors } from "./DamagedConnectors";
import InstallConnectorDialog from "./InstallConnectorDialog";

type StatusKind = "info" | "success" | "error";
type Translate = (key: string, options?: JsonObject) => string;

interface DataSourcesManagerProps {
  showHeader?: boolean;
  showInstallConnector?: boolean;
  showSourceList?: boolean;
}

interface ProviderCard {
  connectorId: string;
  sourceType: string;
  label: string;
}

const KNOWN_PROVIDER_ICONS = new Set<ProviderIconKind>(["sentry", "posthog", "wazuh", "github"]);
const LOG_LEVELS: ReadonlyArray<{ value: LogLevelThreshold; labelKey: string }> = [
  { value: "error", labelKey: "common.dataSourcesManager.error" },
  { value: "warning", labelKey: "common.dataSourcesManager.warning" },
  { value: "info", labelKey: "common.dataSourcesManager.info" },
  { value: "debug", labelKey: "common.dataSourcesManager.debug" },
];
const FIELD_CONFIG_ALIASES = new Map<string, string>([
  ["owner", "orgSlug"],
  ["repos", "projectIds"],
  ["indexUrl", "baseUrl"],
]);
const SYNC_STATUS_KEYS = new Map<string, string>([
  ["in_progress", "common.dataSourcesManager.syncInProgress"],
  ["success", "common.dataSourcesManager.lastSyncSucceeded"],
  ["failed", "common.dataSourcesManager.lastSyncFailed"],
]);

function formatStoredSyncErrorMessage(error: unknown, t: Translate): string {
  const message = markHiddenCharacters(getErrorMessage(error, ""));
  if (message.length === 0) return t("common.dataSourcesManager.unknownSyncError");
  if (/worker api error:\s*not found/i.test(message)) {
    return t("common.dataSourcesManager.workerEndpointUnavailable");
  }

  const apiMarker = message.toLowerCase().indexOf(" api ");
  const detailMarker = apiMarker < 0 ? -1 : message.indexOf(":", apiMarker + 5);
  if (apiMarker < 1 || detailMarker < apiMarker + 6) return message;

  const provider = message.slice(0, apiMarker).trim();
  const status = message.slice(apiMarker + 5, detailMarker).trim();
  if (!/^\d+$/.test(status)) return message;
  const prefix = t("common.dataSourcesManager.apiErrorDetail", { provider, status });
  const detail = message.slice(detailMarker + 1).trim();
  return detail.length > 0 ? `${prefix}: ${detail}` : prefix;
}

function toProjectSlugs(raw: string): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const part of raw.split(/[,\n]/g)) {
    const slug = part.trim();
    if (slug.length === 0 || seen.has(slug)) continue;
    seen.add(slug);
    output.push(slug);
  }
  return output;
}

function formatDate(value: string | null, t: (key: string) => string): string {
  if (value === null || value.length === 0) return t("common.dataSourcesManager.never");
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString(getCurrentLocale());
}

function formatSyncSummary(source: ErrorSourceRow, t: Translate): string {
  const parts = [t("common.dataSourcesManager.lastSyncAt", { value: formatDate(source.lastSyncAt, t) })];
  const rawStatus = source.lastSyncStatus;
  let status = "";
  if (rawStatus !== undefined && rawStatus !== null && rawStatus.length > 0) {
    const statusKey = SYNC_STATUS_KEYS.get(rawStatus);
    status = statusKey !== undefined ? t(statusKey) : rawStatus.replace(/_/g, " ");
  }
  if (status.length > 0) parts.push(status);
  return markHiddenCharacters(parts.join(" - "));
}

function readConnectorDataSourceType(connector: ConnectorDescriptor): string | null {
  return connector.metadata?.dataSource?.sourceType ?? null;
}

function readProviderIconKind(connectorId: string): ProviderIconKind {
  return KNOWN_PROVIDER_ICONS.has(connectorId as ProviderIconKind) ? (connectorId as ProviderIconKind) : "connector";
}

function readSourceConnectorId(source: ErrorSourceRow): string {
  return typeof source.connectorId === "string" && source.connectorId.trim().length > 0 ? source.connectorId.trim() : source.sourceType;
}

function findConnectorDescriptorForSource(
  connectors: ConnectorDescriptor[],
  source: ErrorSourceRow | null,
): ConnectorDescriptor | null {
  if (source === null) return null;
  const connectorId = readSourceConnectorId(source);
  return (
    connectors.find((connector) => connector.id === connectorId) ??
    connectors.find((connector) => readConnectorDataSourceType(connector) === source.sourceType) ??
    null
  );
}

function setupFieldDefaultValue(field: ConnectorDataSourceSetupField): string {
  return field.defaultValue ?? field.options?.[0]?.value ?? "";
}

function inferLocationFromBaseUrl(baseUrl: unknown): string | null {
  if (typeof baseUrl !== "string" || baseUrl.trim().length === 0) return null;
  try {
    const host = new URL(baseUrl).host.toLowerCase();
    if (host === "eu.posthog.com") return "eu";
    if (host === "us.posthog.com") return "us";
  } catch {
    return "self_hosted";
  }
  return "self_hosted";
}

function readConnectorSetupFieldDisplayValue(source: ErrorSourceRow, field: ConnectorDataSourceSetupField): string {
  const config = source.configuration;
  if (config === undefined || field.control === "password") return "";
  const alias = FIELD_CONFIG_ALIASES.get(field.key);
  const value = config[field.key] ?? (alias === undefined ? undefined : config[alias]);
  if (field.key === "location" && value === undefined) {
    return inferLocationFromBaseUrl(config.baseUrl) ?? "";
  }
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string").join(", ");
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return field.control === "select" ? setupFieldDefaultValue(field) : "";
}

function setupFieldLabel(sourceType: string, field: ConnectorDataSourceSetupField, t: Translate): string {
  return markHiddenCharacters(t(`common.dataSourceFields.${sourceType}.${field.key}.label`, { defaultValue: field.label }));
}

function validateSetupFields(
  fields: ConnectorDataSourceSetupField[],
  values: Record<string, string>,
  skipPassword: boolean,
  sourceType: string,
  t: Translate,
): string | null {
  for (const field of fields) {
    if (!field.required || (skipPassword && field.control === "password")) continue;
    const raw = values[field.key] ?? setupFieldDefaultValue(field);
    const missing = field.control === "multiline_list" ? toProjectSlugs(raw).length === 0 : raw.trim().length === 0;
    if (missing) return t("common.dataSourcesManager.fieldRequired", { field: setupFieldLabel(sourceType, field, t) });
  }
  return null;
}

function collectSetupValues(
  fields: ConnectorDataSourceSetupField[],
  values: Record<string, string>,
  mode: "create" | "edit",
): JsonObject {
  const setupValues: JsonObject = {};
  for (const field of fields) {
    const raw = values[field.key] ?? setupFieldDefaultValue(field);
    if (field.control === "multiline_list") {
      setupValues[field.key] = toProjectSlugs(raw);
      continue;
    }
    const trimmed = raw.trim();
    if (mode === "create" || field.control === "password") {
      if (trimmed.length > 0) setupValues[field.key] = trimmed;
      continue;
    }
    setupValues[field.key] = trimmed;
  }
  return setupValues;
}

function syncProviderSelection(
  providerCards: ProviderCard[],
  selectedProviderCard: ProviderCard | null,
  selectedProviderId: string,
  sourceType: string,
  setSelectedProviderId: (connectorId: string) => void,
  setSourceType: (sourceType: string) => void,
): void {
  if (providerCards.length === 0) {
    if (selectedProviderId.length > 0) setSelectedProviderId("");
    if (sourceType.length > 0) setSourceType("");
    return;
  }
  if (selectedProviderCard !== null) {
    if (selectedProviderCard.sourceType !== sourceType) setSourceType(selectedProviderCard.sourceType);
    return;
  }
  const fallback = providerCards.find((card) => card.sourceType === sourceType) ?? providerCards[0];
  if (fallback === undefined) return;
  if (fallback.connectorId !== selectedProviderId) setSelectedProviderId(fallback.connectorId);
  if (fallback.sourceType !== sourceType) setSourceType(fallback.sourceType);
}

function FieldLabel({ children, required = false }: { children: ReactNode; required?: boolean }) {
  return (
    <label className="text-sm text-muted-foreground">
      {children}
      {required && <span className="ml-0.5 text-destructive">*</span>}
    </label>
  );
}

function SelectChevron() {
  return (
    <svg
      className="pointer-events-none absolute right-3 top-1/2 size-3 -translate-y-1/2 text-muted-foreground"
      viewBox="0 0 12 8"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="1,1.5 6,6.5 11,1.5" />
    </svg>
  );
}

function ConnectorSetupFields({
  sourceType,
  fields,
  values,
  mode,
  disabled = false,
  onChange,
  t,
}: {
  sourceType: string;
  fields: ConnectorDataSourceSetupField[];
  values: Record<string, string>;
  mode: "create" | "edit";
  disabled?: boolean;
  onChange: (key: string, nextValue: string) => void;
  t: Translate;
}) {
  return (
    <>
      {fields.map((field) => {
        const value = values[field.key] ?? setupFieldDefaultValue(field);
        let placeholder = markHiddenCharacters(field.placeholder) ?? "";
        if (mode === "edit" && field.control === "password") {
          placeholder = t("common.dataSourcesManager.leaveBlankToKeepToken");
        }
        let description = "";
        if (field.description !== undefined) {
          description = t(`common.dataSourceFields.${sourceType}.${field.key}.description`, {
            defaultValue: markHiddenCharacters(field.description),
          });
        } else if (field.control === "multiline_list") {
          description = t("common.dataSourcesManager.separateMultipleValues");
        }
        const label = setupFieldLabel(sourceType, field, t);
        const isSelect = field.control === "select" && field.options !== undefined;
        return (
          <div key={field.key} className="space-y-1">
            <FieldLabel required={field.required}>{label}</FieldLabel>
            {isSelect && field.options !== undefined && (
              <div className="relative">
                <select
                  className="h-10 w-full appearance-none rounded-md border bg-background pl-3 pr-9 text-sm"
                  value={value}
                  onChange={(event) => { onChange(field.key, event.target.value); }}
                  disabled={disabled}
                >
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {t(`common.dataSourceFields.${sourceType}.${field.key}.option.${option.value}`, {
                        defaultValue: markHiddenCharacters(option.label),
                      })}
                    </option>
                  ))}
                </select>
                <SelectChevron />
              </div>
            )}
            {!isSelect && (
              <Input
                value={value}
                placeholder={placeholder}
                type={field.control === "password" ? "password" : "text"}
                onChange={(event) => { onChange(field.key, event.target.value); }}
                disabled={disabled}
              />
            )}
            {description.length > 0 && <p className="text-xs text-muted-foreground">{description}</p>}
          </div>
        );
      })}
    </>
  );
}

function SyncPolicyFields({
  logLevelThreshold,
  onLogLevelChange,
  syncEnabled,
  onSyncEnabledChange,
  autoDiagnosisEnabled,
  onAutoDiagnosisChange,
  disabled = false,
  t,
}: {
  logLevelThreshold: LogLevelThreshold;
  onLogLevelChange: (value: LogLevelThreshold) => void;
  syncEnabled: boolean;
  onSyncEnabledChange: (value: boolean) => void;
  autoDiagnosisEnabled: boolean;
  onAutoDiagnosisChange: (value: boolean) => void;
  disabled?: boolean;
  t: Translate;
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <label className="text-sm text-muted-foreground">{t("common.dataSourcesManager.logLevelThreshold")}</label>
        <div className="relative">
          <select
            className="h-10 w-32 appearance-none rounded-md border bg-background pl-3 pr-9 text-sm"
            value={logLevelThreshold}
            onChange={(event) => { onLogLevelChange(event.target.value as LogLevelThreshold); }}
            disabled={disabled}
          >
            {LOG_LEVELS.map((level) => (
              <option key={level.value} value={level.value}>{t(level.labelKey)}</option>
            ))}
          </select>
          <SelectChevron />
        </div>
      </div>

      <label className="flex cursor-pointer items-center justify-between gap-3 text-sm text-muted-foreground">
        <span>{t("common.dataSourcesManager.enableScheduledSync")}</span>
        <input
          type="checkbox"
          checked={syncEnabled}
          onChange={(event) => { onSyncEnabledChange(event.target.checked); }}
          disabled={disabled}
        />
      </label>

      <label className="flex cursor-pointer items-start justify-between gap-3 text-sm text-muted-foreground">
        <span>
          <span className="block">{t("common.dataSourcesManager.autoDiagnosis")}</span>
          <span className="mt-0.5 block text-xs text-muted-foreground">
            {t("common.dataSourcesManager.autoDiagnosisHelp")}
          </span>
        </span>
        <input
          type="checkbox"
          checked={autoDiagnosisEnabled}
          onChange={(event) => { onAutoDiagnosisChange(event.target.checked); }}
          disabled={disabled}
        />
      </label>
    </>
  );
}

export default function DataSourcesManager({
  showHeader = true,
  showInstallConnector = true,
  showSourceList = true,
}: DataSourcesManagerProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<{ kind: StatusKind; message: string } | null>(null);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [installDialogOpen, setInstallDialogOpen] = useState(false);
  const [sourceType, setSourceType] = useState("");
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [customSetupFieldValues, setCustomSetupFieldValues] = useState<Record<string, string>>({});
  const [logLevelThreshold, setLogLevelThreshold] = useState<LogLevelThreshold>("error");
  const [syncEnabledOnCreate, setSyncEnabledOnCreate] = useState(true);
  const [autoDiagnosisEnabledOnCreate, setAutoDiagnosisEnabledOnCreate] = useState(true);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [pendingSyncs, setPendingSyncs] = useState<Record<string, true>>({});

  const [editDialogSource, setEditDialogSource] = useState<ErrorSourceRow | null>(null);
  const [editName, setEditName] = useState("");
  const [editLogThreshold, setEditLogThreshold] = useState<LogLevelThreshold>("error");
  const [editSyncEnabled, setEditSyncEnabled] = useState(true);
  const [editAutoDiagnosisEnabled, setEditAutoDiagnosisEnabled] = useState(false);
  const [editSetupFieldValues, setEditSetupFieldValues] = useState<Record<string, string>>({});
  const [editDialogError, setEditDialogError] = useState<string | null>(null);

  const {
    data: sources = [],
    isLoading,
    error: sourcesError,
    refetch: refetchSources,
  } = useErrorSources(Object.keys(pendingSyncs).length > 0 ? 2_000 : false);
  const { data: connectors = [], error: connectorsError, isLoading: connectorsLoading, refetch: refetchConnectors } = useConnectors();
  const loadError = sourcesError ?? connectorsError;
  const { data: systemSettings } = useSystemSettings();
  const createMutation = useCreateErrorSource();
  const deleteMutation = useDeleteErrorSource();
  const syncMutation = useSyncErrorSource();
  const updateMutation = useUpdateErrorSource();
  const updateSystemSettingsMutation = useUpdateSystemSettings();

  const lastUsedExternalSourceId = (systemSettings?.lastUsedExternalSourceId ?? "").trim();
  const pendingSyncIds = useMemo(() => new Set(Object.keys(pendingSyncs)), [pendingSyncs]);
  const actionLoading =
    createMutation.isPending ||
    deleteMutation.isPending ||
    updateMutation.isPending ||
    updateSystemSettingsMutation.isPending;

  const providerCards = useMemo<ProviderCard[]>(() =>
    connectors
      .flatMap((connector) => {
        const connectorSourceType = readConnectorDataSourceType(connector);
        return (
          connectorSourceType === null ? [] : [{ connectorId: connector.id, sourceType: connectorSourceType, label: markHiddenCharacters(connector.name) }]
        );
      })
      .sort((left, right) => left.label.localeCompare(right.label) || left.connectorId.localeCompare(right.connectorId)),
  [connectors]);

  const selectedProviderCard = useMemo(
    () => providerCards.find((card) => card.connectorId === selectedProviderId) ?? null,
    [providerCards, selectedProviderId],
  );
  const availableProviderSummary = providerCards.map((card) => card.label).join(", ");
  const connectorsById = new Map(connectors.map((connector) => [connector.id, connector]));
  const selectedConnector =
    connectors.find((connector) => connector.id === selectedProviderId) ??
    connectors.find((connector) => readConnectorDataSourceType(connector) === sourceType) ??
    null;
  const selectedSetupFields = selectedConnector?.metadata?.dataSource?.setupFields ?? [];
  const editDialogConnector = findConnectorDescriptorForSource(connectors, editDialogSource);

  syncProviderSelection(
    providerCards,
    selectedProviderCard,
    selectedProviderId,
    sourceType,
    setSelectedProviderId,
    setSourceType,
  );

  function resetCreateDialog() {
    setCustomSetupFieldValues({});
    setDialogError(null);
    setShowAdvanced(false);
    setLogLevelThreshold("error");
    setSyncEnabledOnCreate(true);
    setAutoDiagnosisEnabledOnCreate(true);
  }

  function readCreateValidationError(trimmedName: string): string | null {
    if (trimmedName.length === 0) return t("common.dataSourcesManager.sourceNameRequired");
    if (selectedProviderCard === null || selectedConnector === null) return t("common.dataSourcesManager.selectConnectorFirst");
    return validateSetupFields(selectedSetupFields, customSetupFieldValues, false, sourceType, t);
  }

  const createSource = async () => {
    const trimmedName = sourceName.trim();
    const validationError = readCreateValidationError(trimmedName);
    if (validationError !== null) {
      setDialogError(validationError);
      return;
    }
    const input: CreateErrorSourceInput = {
      connectorId: selectedConnector?.id ?? selectedProviderCard?.connectorId ?? sourceType,
      sourceType,
      name: trimmedName,
      setupValues: collectSetupValues(selectedSetupFields, customSetupFieldValues, "create"),
      logLevelThreshold,
      syncEnabled: syncEnabledOnCreate,
      autoDiagnosisEnabled: autoDiagnosisEnabledOnCreate,
    };
    try {
      const created = await createMutation.mutateAsync(input);
      // Not awaited: the source exists now, so a failure here must not offer to create it again.
      if (lastUsedExternalSourceId.length === 0) {
        updateSystemSettingsMutation.mutate({ data: { lastUsedExternalSourceId: created.id } });
      }
      resetCreateDialog();
      setAddDialogOpen(false);
      toast.success(t("common.dataSourcesManager.linkedSource", { name: trimmedName }));
    } catch (err) {
      setDialogError(t("common.dataSourcesManager.linkSourceFailed", { error: formatStoredSyncErrorMessage(err, t) }));
    }
  };

  const removeSource = async (source: ErrorSourceRow) => {
    const wasLastUsed = source.id === lastUsedExternalSourceId;
    try {
      await deleteMutation.mutateAsync(source.id);
      if (wasLastUsed) await updateSystemSettingsMutation.mutateAsync({ data: { lastUsedExternalSourceId: null } });
      toast.success(t("common.dataSourcesManager.removedSource", { name: markHiddenCharacters(source.name) }));
    } catch (err) {
      setStatus({ kind: "error", message: t("common.dataSourcesManager.removeSourceFailed", { error: formatStoredSyncErrorMessage(err, t) }) });
    }
  };

  const openEditDialog = (source: ErrorSourceRow) => {
    const connector = findConnectorDescriptorForSource(connectors, source);
    const setupFields = connector?.metadata?.dataSource?.setupFields ?? [];
    setEditName(source.name);
    setEditLogThreshold(source.logLevelThreshold ?? "error");
    setEditSyncEnabled(source.syncEnabled);
    setEditAutoDiagnosisEnabled(source.autoDiagnosisEnabled);
    setEditSetupFieldValues(
      Object.fromEntries(
        setupFields.map((field) => [field.key, readConnectorSetupFieldDisplayValue(source, field)]),
      ),
    );
    setEditDialogError(null);
    setEditDialogSource(source);
  };

  const saveEdit = async () => {
    if (editDialogSource === null) return;
    const source = editDialogSource;
    const connector = findConnectorDescriptorForSource(connectors, source);
    const setupFields = connector?.metadata?.dataSource?.setupFields ?? [];
    const trimmedName = editName.trim();
    const validationError = trimmedName.length === 0 ? t("common.dataSourcesManager.sourceNameRequired") : validateSetupFields(setupFields, editSetupFieldValues, true, source.sourceType, t);
    if (validationError !== null) {
      setEditDialogError(validationError);
      return;
    }
    try {
      await updateMutation.mutateAsync({
        id: source.id,
        name: trimmedName,
        setupValues: collectSetupValues(setupFields, editSetupFieldValues, "edit"),
        logLevelThreshold: editLogThreshold,
        syncEnabled: editSyncEnabled,
        autoDiagnosisEnabled: editAutoDiagnosisEnabled,
      });
      setEditSetupFieldValues({});
      setEditDialogSource(null);
      toast.success(t("common.dataSourcesManager.updatedSource", { name: trimmedName }));
    } catch (err) {
      setEditDialogError(t("common.dataSourcesManager.updateSourceFailed", { error: formatStoredSyncErrorMessage(err, t) }));
    }
  };

  const clearPendingSync = (sourceId: string) => {
    setPendingSyncs((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== sourceId)));
  };

  const runSync = (source: ErrorSourceRow) => {
    setPendingSyncs((current) => ({ ...current, [source.id]: true }));
    void refetchSources();
    syncMutation.mutate(
      { id: source.id, logLevelThreshold: source.logLevelThreshold ?? "error", syncEnabled: source.syncEnabled },
      {
        onSuccess: (result) => {
          clearPendingSync(source.id);
          void refetchSources();
          toast.success(t("common.dataSourcesManager.syncCompleteForSource", { source: markHiddenCharacters(source.name) }), {
            description: t("common.dataSourcesManager.syncResultCounts", {
              issues: result.syncedIssues,
              events: result.syncedEvents,
            }),
          });
        },
        onError: (err) => {
          clearPendingSync(source.id);
          void refetchSources();
          const message = formatStoredSyncErrorMessage(err, t);
          setStatus({ kind: "error", message: t("common.dataSourcesManager.syncFailedWithMessage", { message }) });
          toast.error(t("common.dataSourcesManager.syncFailedForSource", { source: markHiddenCharacters(source.name) }), {
            description: message,
          });
        },
      },
    );
  };

  const namePlaceholder = selectedProviderCard === null ? t("common.dataSourcesManager.sourceNamePlaceholder") : t("common.dataSourcesManager.sourceNameProviderPlaceholder", { provider: selectedProviderCard.label });

  const actionButtons = (
    <>
      {showInstallConnector && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setInstallDialogOpen(true);
          }}
          data-tour="data-sources-install-connector"
        >
          <Download className="size-4" />
          {t("common.dataSourcesManager.installConnector")}
        </Button>
      )}
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          setAddDialogOpen(true);
        }}
        disabled={actionLoading}
        data-tour="data-sources-add-source"
      >
        {t("common.dataSourcesManager.addExternalSource")}
      </Button>
    </>
  );

  let statusClassName = "border-border text-muted-foreground";
  if (status?.kind === "error") statusClassName = "border-destructive/40 text-destructive";
  else if (status?.kind === "success") statusClassName = "border-primary/40 text-primary";

  const visiblePageClass = "space-y-4 transition-all duration-300 ease-out translate-x-0 opacity-100";
  const hiddenLeftClass =
    "absolute inset-0 space-y-4 transition-all duration-300 ease-out pointer-events-none -translate-x-full opacity-0";
  const hiddenRightClass =
    "absolute inset-0 space-y-4 transition-all duration-300 ease-out pointer-events-none translate-x-full opacity-0";
  const credentialsPageClassName = showAdvanced ? hiddenLeftClass : visiblePageClass;
  const advancedPageClassName = showAdvanced ? visiblePageClass : hiddenRightClass;

  const editSetupFields = editDialogConnector?.metadata?.dataSource?.setupFields ?? [];
  const editSourceType = editDialogConnector ? (readConnectorDataSourceType(editDialogConnector) ?? "") : "";
  const emptyDescription = availableProviderSummary.length > 0 ? t("settings.connectorsEmpty.availableSources", { sources: availableProviderSummary }) : t("settings.connectorsEmpty.hint");

  return (
    <div className="space-y-4">
      {showHeader && (
        <div className="flex flex-wrap items-start justify-between gap-3 pb-2">
          <div className="min-w-0">
            <h2 className={settingsPageTitleClass}>{t("common.dataSourcesManager.externalSources")}</h2>
            <p className={`mt-1 ${settingsDescriptionClass}`}>
              {t("common.dataSourcesManager.connectExternalServicesToFeed")}
            </p>
          </div>
          <div className="flex items-center gap-2">{actionButtons}</div>
        </div>
      )}
      {!showHeader && <div className="flex justify-end gap-2">{actionButtons}</div>}

      {status !== null && <div className={`rounded border px-3 py-2 text-sm ${statusClassName}`}>{status.message}</div>}

      <DamagedConnectors />

      {showSourceList && isLoading && (
        <p className="text-sm text-muted-foreground">{t("common.dataSourcesManager.loadingExternalSources")}</p>
      )}
      {showSourceList && !isLoading && loadError !== null && (
        <FetchErrorState
          title={t("common.dataSourcesManager.sourcesLoadFailed")}
          error={loadError}
          onRetry={() => {
            void refetchSources();
            void refetchConnectors();
          }}
        />
      )}
      {showSourceList && !isLoading && sources.length === 0 && loadError === null && (
        <SettingsEmptyState
          icon={Puzzle}
          title={t("common.dataSourcesManager.noExternalSourcesConnected")}
          description={emptyDescription}
        />
      )}
      {showSourceList && !isLoading && sources.length > 0 && (
        <div className="rounded-lg border border-border divide-y divide-border">
          {sources.map((source) => {
            const sourceConnectorName = markHiddenCharacters(connectorsById.get(readSourceConnectorId(source))?.name);
            const normalizedConnectorName = sourceConnectorName?.trim().toLowerCase() ?? "";
            const showConnectorNameBadge =
              normalizedConnectorName.length > 0 &&
              normalizedConnectorName !== source.sourceType.trim().toLowerCase();
            const sourceIsSyncing = pendingSyncIds.has(source.id) || source.lastSyncStatus === "in_progress";
            const syncSummary = sourceIsSyncing ? t("common.dataSourcesManager.syncing") : formatSyncSummary(source, t);

            return (
              <div key={source.id} className="px-4 py-3">
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{markHiddenCharacters(source.name)}</span>
                      {showConnectorNameBadge && <Badge variant="secondary">{sourceConnectorName}</Badge>}
                      <Badge variant="secondary">{markHiddenCharacters(source.sourceType)}</Badge>
                      {source.syncEnabled && (
                        <Badge variant="secondary">{t("common.dataSourcesManager.autoSyncOn")}</Badge>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {syncSummary}
                      {!sourceIsSyncing && source.lastSyncError !== null && source.lastSyncError.length > 0 && (
                        <span className="text-destructive">
                          {" - "}
                          {formatStoredSyncErrorMessage(source.lastSyncError, t)}
                        </span>
                      )}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => { openEditDialog(source); }}
                      disabled={actionLoading}
                      aria-label={t("common.dataSourcesManager.editSource")}
                      title={t("common.dataSourcesManager.editSource")}
                      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                    >
                      <Pencil size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => { runSync(source); }}
                      disabled={actionLoading || sourceIsSyncing}
                      aria-label={t("common.dataSourcesManager.syncNow")}
                      title={t("common.dataSourcesManager.syncNow")}
                      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                    >
                      <RefreshCw
                        size={16}
                        aria-hidden="true"
                        className={sourceIsSyncing ? "animate-spin" : undefined}
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeSource(source)}
                      disabled={actionLoading}
                      aria-label={t("common.dataSourcesManager.removeSource")}
                      title={t("common.dataSourcesManager.removeSource")}
                      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-destructive disabled:opacity-50"
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <InstallConnectorDialog open={installDialogOpen} onOpenChange={setInstallDialogOpen} />

      <Dialog open={addDialogOpen} onOpenChange={(open) => { setAddDialogOpen(open); if (!open) resetCreateDialog(); }}>
        <DialogContent className="max-h-[88vh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t("common.dataSourcesManager.connectExternalSource")}</DialogTitle>
            <DialogDescription>{t("common.dataSourcesManager.connectAnErrorTrackingConnector")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 overflow-y-auto">
            <div data-tour="data-sources-provider-picker" className="space-y-2">
              <label className="text-sm text-muted-foreground">{t("common.dataSourcesManager.sourceType")}</label>
              {connectorsLoading && (
                <p className="text-sm text-muted-foreground">
                  {t("common.dataSourcesManager.loadingExternalSources")}
                </p>
              )}
              {!connectorsLoading && connectorsError !== null && (
                <p role="alert" className="text-sm text-destructive">
                  {t("common.dataSourcesManager.installIndexError")}{" "}
                  <button type="button" className="underline" onClick={() => { void refetchConnectors(); }}>
                    {t("common.actions.tryAgain")}
                  </button>
                </p>
              )}
              {!connectorsLoading && connectorsError === null && providerCards.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  {t("common.dataSourcesManager.installNone")}
                </p>
              )}
              {!connectorsLoading && connectorsError === null && providerCards.length > 0 && (
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {providerCards.map((card) => {
                    const selected = selectedProviderId === card.connectorId;
                    return (
                      <button
                        key={card.connectorId}
                        type="button"
                        onClick={() => {
                          setSelectedProviderId(card.connectorId);
                          setSourceType(card.sourceType);
                          setSourceName("");
                          setCustomSetupFieldValues({});
                          setDialogError(null);
                        }}
                        aria-pressed={selected}
                        className={`flex flex-col items-center gap-2 rounded-lg border p-3 text-sm transition-colors ${selected ? "border-primary bg-primary/10 ring-1 ring-primary" : "border-border bg-card hover:border-primary/50"}`}
                      >
                        <ProviderIcon
                          kind={readProviderIconKind(card.connectorId)}
                          size={32}
                          className={selected ? "transition" : "opacity-40 grayscale transition"}
                        />
                        <span className="font-medium">{card.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="space-y-1">
              <FieldLabel required>{t("common.dataSourcesManager.labelName")}</FieldLabel>
              <Input
                placeholder={namePlaceholder}
                value={sourceName}
                onChange={(event) => {
                  setSourceName(event.target.value);
                }}
              />
            </div>

            <div data-tour="data-sources-credentials" className="relative overflow-hidden">
              <div className={credentialsPageClassName} aria-hidden={showAdvanced}>
                <div className="space-y-3">
                  {selectedConnector !== null && selectedSetupFields.length === 0 && (
                    <p className="text-sm text-muted-foreground">
                      {t("common.dataSourcesManager.connectorDoesNotRequireConnectionFields")}
                    </p>
                  )}
                  <ConnectorSetupFields
                    sourceType={sourceType}
                    fields={selectedSetupFields}
                    values={customSetupFieldValues}
                    mode="create"
                    onChange={(key, nextValue) => {
                      setCustomSetupFieldValues((current) => ({ ...current, [key]: nextValue }));
                    }}
                    t={t}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowAdvanced(true);
                  }}
                  className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
                >
                  <span>{t("common.dataSourcesManager.advancedOptions")}</span>
                  <svg
                    className="size-3.5"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <line x1="1" y1="6" x2="10" y2="6" />
                    <polyline points="6,2 10,6 6,10" />
                  </svg>
                </button>
              </div>

              <div className={advancedPageClassName} aria-hidden={!showAdvanced}>
                <button
                  type="button"
                  onClick={() => {
                    setShowAdvanced(false);
                  }}
                  className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
                >
                  <svg
                    className="size-3.5"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="6,2 2,6 6,10" />
                    <line x1="2" y1="6" x2="11" y2="6" />
                  </svg>
                  <span>{t("common.dataSourcesManager.advancedOptions")}</span>
                </button>
                <SyncPolicyFields
                  logLevelThreshold={logLevelThreshold}
                  onLogLevelChange={setLogLevelThreshold}
                  syncEnabled={syncEnabledOnCreate}
                  onSyncEnabledChange={setSyncEnabledOnCreate}
                  autoDiagnosisEnabled={autoDiagnosisEnabledOnCreate}
                  onAutoDiagnosisChange={setAutoDiagnosisEnabledOnCreate}
                  t={t}
                />
              </div>
            </div>

            {dialogError && (
              <div
                role="alert"
                className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {dialogError}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setAddDialogOpen(false);
                resetCreateDialog();
              }}
              disabled={actionLoading}
            >
              {t("common.actions.cancel")}
            </Button>
            <Button
              variant="outline"
              onClick={() => void createSource()}
              disabled={actionLoading || readCreateValidationError(sourceName.trim()) !== null}
            >
              {createMutation.isPending ? t("common.dataSourcesManager.connecting") : t("common.dataSourcesManager.saveSource")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={editDialogSource != null}
        onOpenChange={(open) => {
          if (!open) {
            setEditSetupFieldValues({});
            setEditDialogSource(null);
            setEditDialogError(null);
          }
        }}
      >
        <DialogContent className="max-h-[88vh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("common.dataSourcesManager.editExternalSource")}</DialogTitle>
            <DialogDescription>{t("common.dataSourcesManager.editDescription")}</DialogDescription>
          </DialogHeader>
          {editDialogSource !== null && (
            <div className="space-y-4 overflow-y-auto">
              <div className="space-y-1">
                <FieldLabel required>{t("common.dataSourcesManager.labelName")}</FieldLabel>
                <Input
                  value={editName}
                  onChange={(event) => {
                    setEditName(event.target.value);
                  }}
                  disabled={updateMutation.isPending}
                />
              </div>
              {editSetupFields.length === 0 && (
                <div className="rounded-md border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
                  {t("common.dataSourcesManager.installOrEnableConnectorToEditConnectionFields")}
                </div>
              )}
              {editSetupFields.length > 0 && (
                <ConnectorSetupFields
                  sourceType={editSourceType}
                  fields={editSetupFields}
                  values={editSetupFieldValues}
                  mode="edit"
                  disabled={updateMutation.isPending}
                  onChange={(key, nextValue) => {
                    setEditSetupFieldValues((current) => ({ ...current, [key]: nextValue }));
                  }}
                  t={t}
                />
              )}
              <SyncPolicyFields
                logLevelThreshold={editLogThreshold}
                onLogLevelChange={setEditLogThreshold}
                syncEnabled={editSyncEnabled}
                onSyncEnabledChange={setEditSyncEnabled}
                autoDiagnosisEnabled={editAutoDiagnosisEnabled}
                onAutoDiagnosisChange={setEditAutoDiagnosisEnabled}
                disabled={updateMutation.isPending}
                t={t}
              />
              {editDialogError !== null && editDialogError.length > 0 && (
                <div
                  role="alert"
                  className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                >
                  {editDialogError}
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setEditSetupFieldValues({});
                setEditDialogSource(null);
                setEditDialogError(null);
              }}
              disabled={updateMutation.isPending}
            >
              {t("common.actions.cancel")}
            </Button>
            <Button variant="outline" onClick={() => void saveEdit()} disabled={updateMutation.isPending}>
              {updateMutation.isPending ? t("common.actions.saving") : t("common.actions.saveChanges")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
