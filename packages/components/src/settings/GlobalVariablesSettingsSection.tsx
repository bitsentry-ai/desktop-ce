import { useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { Braces, ChevronDown } from "lucide-react";
import {
  useCreateGlobalVariable,
  useDeleteGlobalVariable,
  useGlobalVariables,
  useUpdateGlobalVariable,
} from "../services/hooks";
import type { GlobalVariable } from "../services/contracts";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { useToast } from "../hooks/use-toast";
import { useDebouncedAutoSave, type AutoSaveStatus } from "../hooks/useDebouncedAutoSave";
import { useTranslation } from "@bitsentry-ce/i18n";
import { FetchErrorState } from "../runbook/results/ResultsStates";
import { SettingsEmptyState } from "./SettingsEmptyState";
import {
  settingsDescriptionClass,
  settingsLabelClass,
  settingsPageTitleClass,
  settingsSectionTitleClass,
} from "./SettingsRow";
import { cn } from "../lib/utils";

const GLOBAL_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const formatGlobalVariableReference = (key: string) => `\${globals.${key}}`;
const inputCls =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-primary/50";

interface GlobalVariableDraft {
  key: string;
  value?: string;
  description: string;
  secure: boolean;
}

interface GlobalVariablesSettingsSectionProps {
  id?: string;
  className?: string;
  title?: string | null;
  description?: string;
  pageTitle?: boolean;
}

function toDraft(globalVariable?: GlobalVariable): GlobalVariableDraft {
  const secure = globalVariable?.secure === true;
  let value: string | undefined = "";
  if (globalVariable !== undefined) {
    value = secure ? undefined : globalVariable.value;
  }
  return {
    key: globalVariable?.key ?? "",
    value,
    description: globalVariable?.description ?? "",
    secure,
  };
}

function toPayload(draft: GlobalVariableDraft) {
  const description = draft.description.trim();
  return {
    key: draft.key.trim(),
    secure: draft.secure,
    ...(description.length > 0 && { description }),
    ...(draft.value !== undefined && { value: draft.value }),
  };
}

function validateDraft(
  draft: GlobalVariableDraft,
  globals: GlobalVariable[],
  currentId: string | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string | null {
  const key = draft.key.trim();
  if (key.length === 0) return t("common.globalVariablesSettingsSection.keyIsRequired");
  if (!GLOBAL_KEY_PATTERN.test(key)) {
    return t("common.globalVariablesSettingsSection.keyFormatHelp");
  }
  if (globals.some((item) => item.id !== currentId && item.key === key)) {
    return t("common.globalVariablesSettingsSection.variableAlreadyExists", { key });
  }
  const current = currentId === undefined ? undefined : globals.find((item) => item.id === currentId);
  if (draft.secure && current?.secure !== true && draft.value?.trim() === "") {
    return t("common.globalVariablesSettingsSection.secretIsRequired");
  }
  if (current !== undefined && (current.secure === true) !== draft.secure && draft.value === undefined) {
    return t("common.globalVariablesSettingsSection.enterReplacementValue");
  }
  return null;
}

function TextField({ label, className, ...input }: { label: string } & ComponentProps<"input">) {
  return (
    <div className={className}>
      <label className="block text-xs font-medium text-foreground mb-1.5">{label}</label>
      <input {...input} className={inputCls} />
    </div>
  );
}

function GlobalVariableFields({
  draft,
  keyPlaceholder,
  securePlaceholder,
  onChange,
  onValueFocus,
}: {
  draft: GlobalVariableDraft;
  keyPlaceholder?: string;
  securePlaceholder: string;
  onChange: (patch: Partial<GlobalVariableDraft>) => void;
  onValueFocus?: () => void;
}) {
  const { t } = useTranslation();
  const valueLabelKey =
    draft.secure ? "common.globalVariablesSettingsSection.secretValue" : "common.globalVariablesSettingsSection.value";

  return (
    <div className="grid gap-3 md:grid-cols-2">
      <TextField
        label={t("common.globalVariablesSettingsSection.key")}
        value={draft.key}
        onChange={(event) => { onChange({ key: event.target.value }); }}
        placeholder={keyPlaceholder}
      />
      <TextField
        label={t(valueLabelKey)}
        type={draft.secure ? "password" : "text"}
        value={draft.value ?? ""}
        onChange={(event) => { onChange({ value: event.target.value }); }}
        onFocus={onValueFocus}
        placeholder={draft.secure ? securePlaceholder : t("common.globalVariablesSettingsSection.value")}
      />
      <TextField
        className="md:col-span-2"
        label={t("common.globalVariablesSettingsSection.description")}
        value={draft.description}
        onChange={(event) => { onChange({ description: event.target.value }); }}
        placeholder={t("common.globalVariablesSettingsSection.optionalDescription")}
      />
    </div>
  );
}

const SAVE_STATUS_KEYS: Record<AutoSaveStatus, string> = {
  idle: "common.globalVariablesSettingsSection.autoSaved",
  pending: "common.actions.saving",
  saving: "common.actions.saving",
  saved: "common.globalVariablesSettingsSection.saved",
  error: "common.globalVariablesSettingsSection.saveError",
};

function VariablePanel({
  globalVariable,
  globals,
  draft,
  onDraftChange,
  onUpdate,
  onDelete,
  isPendingDelete,
}: {
  globalVariable: GlobalVariable;
  globals: GlobalVariable[];
  draft: GlobalVariableDraft;
  onDraftChange: (draft: GlobalVariableDraft) => void;
  onUpdate: (id: string, draft: GlobalVariableDraft) => Promise<void>;
  onDelete: () => boolean | Promise<boolean>;
  isPendingDelete: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const { status, saveError, schedule, cancel } = useDebouncedAutoSave({
    value: draft,
    onSave: (value) => onUpdate(globalVariable.id, value),
    enabled: expanded,
    validate: (value) => validateDraft(value, globals, globalVariable.id, t),
  });

  function editDraft(patch: Partial<GlobalVariableDraft>) {
    const next = { ...draft, ...patch };
    onDraftChange(next);
    schedule(next);
  }

  const activeError = validateDraft(draft, globals, globalVariable.id, t) ?? saveError;

  return (
    <div className="border border-border rounded-lg bg-card overflow-hidden">
      <button
        type="button"
        onClick={() => {
          if (expanded) cancel();
          setExpanded(!expanded);
        }}
        className="w-full flex items-center gap-2 px-4 py-3 text-left hover:bg-accent/50 transition-colors"
      >
        <span className="text-sm font-medium text-foreground truncate font-mono">{globalVariable.key}</span>
        {globalVariable.secure === true && (
          <Badge variant="secondary">{t("common.globalVariablesSettingsSection.secure")}</Badge>
        )}
        <span className="flex-1" />
        <ChevronDown
          className={cn("h-4 w-4 text-muted-foreground shrink-0 transition-transform", expanded && "rotate-180")}
        />
      </button>

      {expanded && (
        <div className="border-t border-border px-4 py-4 space-y-4">
          <GlobalVariableFields
            draft={draft}
            securePlaceholder={t("common.globalVariablesSettingsSection.leaveBlankToKeepThe")}
            onChange={editDraft}
            onValueFocus={() => {
              if ((globalVariable.secure === true) !== draft.secure && draft.value === undefined) {
                editDraft({ value: "" });
              }
            }}
          />

          <label className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={draft.secure}
              onChange={(event) => {
                editDraft({
                  secure: event.target.checked,
                  value: globalVariable.secure === true && !event.target.checked ? undefined : draft.value,
                });
              }}
            />
            {t("common.globalVariablesSettingsSection.secureValue")}
          </label>

          {activeError !== null && <p className="text-xs text-destructive">{activeError}</p>}

          <div className="flex items-center justify-between gap-3">
            <div data-tour="settings-global-variable-reference" className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              <span>{t("common.globalVariablesSettingsSection.useAs")} </span>
              <code className="text-foreground">{formatGlobalVariableReference(globalVariable.key)}</code>
              <span> · </span>
              <span className={status === "error" ? "text-destructive" : "text-muted-foreground"}>
                {t(SAVE_STATUS_KEYS[status])}
              </span>
            </div>
            <Button type="button" size="sm" variant="outline" disabled={isPendingDelete} onClick={() => { setConfirming(true); }}>
              {t("common.actions.delete")}
            </Button>
            {confirming && (
              <ConfirmDialog
                title={t("common.globalVariablesSettingsSection.deleteTitle", { key: globalVariable.key })}
                description={t("common.globalVariablesSettingsSection.deleteDescription")}
                action={t("common.actions.delete")}
                onConfirm={async () => { if (await onDelete()) cancel(); }}
                onClose={() => { setConfirming(false); }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function CreatePanel({
  draft,
  setDraft,
  onSave,
  onCancel,
  error,
  isPending,
}: {
  draft: GlobalVariableDraft;
  setDraft: React.Dispatch<React.SetStateAction<GlobalVariableDraft>>;
  onSave: () => void | Promise<void>;
  onCancel: () => void;
  error: string | null;
  isPending: boolean;
}) {
  const { t } = useTranslation();
  const [showError, setShowError] = useState(false);

  return (
    <div className="border border-border rounded-lg bg-card overflow-hidden">
      <div className="px-4 py-4 space-y-4">
        <div>
          <h3 className={settingsLabelClass}>{t("common.globalVariablesSettingsSection.newVariable")}</h3>
          <p className={settingsDescriptionClass}>
            {t("common.globalVariablesSettingsSection.reusableValueHelp")}{" "}
            <code>{t("common.globalVariablesSettingsSection.globalsKey")}</code>.
          </p>
        </div>
        <GlobalVariableFields
          draft={draft}
          keyPlaceholder="environment"
          securePlaceholder={t("common.globalVariablesSettingsSection.secretValue")}
          onChange={(patch) => {
            if (patch.key !== undefined) setShowError(true);
            setDraft((current) => ({ ...current, ...patch }));
          }}
        />
        {showError && error !== null && <p className="text-sm text-destructive">{error}</p>}
        <div className="flex items-center justify-between gap-2">
          <label className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={draft.secure}
              onChange={(event) => {
                setDraft((current) => ({ ...current, secure: event.target.checked, value: "" }));
              }}
            />
            {t("common.globalVariablesSettingsSection.secureValue")}
          </label>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={onCancel}>
              {t("common.actions.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="text-primary hover:bg-primary/10 hover:text-primary border-primary/30"
              onClick={() => {
                setShowError(true);
                void onSave();
              }}
              disabled={isPending}
            >
              {t("common.globalVariablesSettingsSection.create")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

const noGlobals: GlobalVariable[] = [];

export function GlobalVariablesSettingsSection({
  id = "global-variables",
  className,
  title,
  description,
  pageTitle = false,
}: GlobalVariablesSettingsSectionProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { data: globals = noGlobals, isLoading, isLoadingError, error: loadError, refetch } = useGlobalVariables();
  const createMutation = useCreateGlobalVariable();
  const updateMutation = useUpdateGlobalVariable();
  const deleteMutation = useDeleteGlobalVariable();
  const [creating, setCreating] = useState(false);
  const [createDraft, setCreateDraft] = useState<GlobalVariableDraft>(() => toDraft());
  const [drafts, setDrafts] = useState<Record<string, GlobalVariableDraft>>({});
  const [draftGlobals, setDraftGlobals] = useState<GlobalVariable[] | null>(null);

  if (!isLoading && draftGlobals !== globals) {
    setDraftGlobals(globals);
    setDrafts((current) =>
      Object.fromEntries(globals.map((item) => [item.id, current[item.id] ?? toDraft(item)])),
    );
  }

  const sortedGlobals = useMemo(
    () => [...globals].sort((left, right) => left.key.localeCompare(right.key)),
    [globals],
  );
  const createError = creating ? validateDraft(createDraft, sortedGlobals, undefined, t) : null;

  const cancelCreate = () => {
    setCreating(false);
    setCreateDraft(toDraft());
  };

  const refreshGlobals = async () => {
    const blocked = Object.entries(drafts).filter(
      ([entryId, draft]) => validateDraft(draft, globals, entryId, t) !== null,
    );
    const fresh = (await refetch()).data ?? [];
    for (const [entryId, draft] of blocked) {
      const current = fresh.find((item) => item.id === entryId);
      if (current === undefined || validateDraft(draft, fresh, entryId, t) !== null) continue;
      if (JSON.stringify(toDraft(current)) === JSON.stringify(draft)) continue;
      await updateGlobal(entryId, draft, false);
    }
  };

  const updateGlobal = async (entryId: string, draft: GlobalVariableDraft, refresh = true) => {
    await updateMutation.mutateAsync({ id: entryId, patch: toPayload(draft) });
    if (refresh) await refreshGlobals();
  };

  const toastError = (title: string, error: unknown) => {
    const description = error instanceof Error ? error.message : t("common.globalVariablesSettingsSection.unknownError");
    toast({ title, description, variant: "destructive" });
  };

  const saveCreate = async () => {
    if (createError !== null) {
      toast({
        title: t("common.globalVariablesSettingsSection.invalidGlobalVariable"),
        description: createError,
        variant: "destructive",
      });
      return;
    }
    try {
      await createMutation.mutateAsync(toPayload({ ...createDraft, value: createDraft.value || undefined }));
      cancelCreate();
      await refreshGlobals();
      toast({ title: t("common.globalVariablesSettingsSection.globalVariableCreated") });
    } catch (error) {
      toastError(t("common.globalVariablesSettingsSection.failedToCreateGlobalVariable"), error);
    }
  };

  const removeGlobal = async (globalVariable: GlobalVariable) => {
    try {
      await deleteMutation.mutateAsync(globalVariable.id);
      await refreshGlobals();
      toast({ title: t("common.globalVariablesSettingsSection.deletedVariable", { key: globalVariable.key }) });
      return true;
    } catch (error) {
      toastError(t("common.globalVariablesSettingsSection.failedToDeleteGlobalVariable"), error);
      return false;
    }
  };

  let globalsContent: ReactNode;
  if (isLoading) {
    globalsContent = (
      <div className="rounded-lg border border-border bg-card px-4 py-6 text-sm text-muted-foreground">
        {t("common.globalVariablesSettingsSection.loadingGlobalVariables")}
      </div>
    );
  } else if (isLoadingError) {
    globalsContent = (
      <FetchErrorState
        title={t("common.globalVariablesSettingsSection.loadFailed")}
        error={loadError}
        onRetry={() => { void refetch(); }}
      />
    );
  } else if (sortedGlobals.length === 0 && !creating) {
    globalsContent = (
      <SettingsEmptyState
        icon={Braces}
        title={t("common.globalVariablesSettingsSection.noGlobalVariablesSavedYet")}
        description={t("settings.globalVariables.emptyDescription")}
      />
    );
  } else {
    globalsContent = sortedGlobals.map((globalVariable) => (
      <VariablePanel
        key={globalVariable.id}
        globalVariable={globalVariable}
        globals={globals}
        draft={drafts[globalVariable.id] ?? toDraft(globalVariable)}
        onDraftChange={(draft) => { setDrafts((current) => ({ ...current, [globalVariable.id]: draft })); }}
        onUpdate={updateGlobal}
        onDelete={() => removeGlobal(globalVariable)}
        isPendingDelete={deleteMutation.isPending}
      />
    ));
  }

  return (
    <section id={id} data-tour="settings-global-variables" className={className}>
      <div className={cn("flex items-start justify-between gap-3", pageTitle ? "mb-6" : "mb-4")}>
        <div>
          {title !== null && (
            <h2 className={pageTitle ? settingsPageTitleClass : settingsSectionTitleClass}>
              {title ?? t("navigation.navbar.globalVariables")}
            </h2>
          )}
          {description !== undefined && description !== "" && (
            <p className={cn(pageTitle && "mt-1", settingsDescriptionClass)}>{description}</p>
          )}
        </div>
        {!creating && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => { setCreating(true); }}
          >
            {t("common.globalVariablesSettingsSection.addVariable")}
          </Button>
        )}
      </div>
      <div className="space-y-2">
        {creating && (
          <CreatePanel
            draft={createDraft}
            setDraft={setCreateDraft}
            onSave={saveCreate}
            onCancel={cancelCreate}
            error={createError}
            isPending={createMutation.isPending}
          />
        )}
        {globalsContent}
      </div>
    </section>
  );
}
