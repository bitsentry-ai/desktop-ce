import type { JsonObject } from '../json.types'
import { useMemo, useState, type ReactNode } from "react";
import { Braces } from "lucide-react";
import {
  useCreateGlobalVariable,
  useDeleteGlobalVariable,
  useGlobalVariables,
  useUpdateGlobalVariable,
} from "../services/hooks";
import type { GlobalVariable } from "../services/contracts";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { useToast } from "../hooks/use-toast";
import { useDebouncedAutoSave, type AutoSaveStatus } from "../hooks/useDebouncedAutoSave";
import { useTranslation } from "@bitsentry-ce/i18n";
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
  title?: string;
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

function validateDraft(
  draft: GlobalVariableDraft,
  globals: GlobalVariable[],
  currentId?: string,
  t?: (key: string, options?: JsonObject) => string,
): string | null {
  const translate = (key: string, defaultValue: string, options?: JsonObject) =>
    t?.(key, { defaultValue, ...options }) ?? defaultValue;
  const key = draft.key.trim();
  if (key.length === 0) return translate("common.globalVariablesSettingsSection.keyIsRequired", "Key is required.");
  if (!GLOBAL_KEY_PATTERN.test(key)) {
    return translate(
      "common.globalVariablesSettingsSection.keyFormatHelp",
      "Keys must start with a letter or underscore and use only letters, numbers, underscores, dots, and hyphens.",
    );
  }
  if (globals.some((item) => item.id !== currentId && item.key === key)) {
    return translate(
      "common.globalVariablesSettingsSection.variableAlreadyExists",
      'Global variable "{{key}}" already exists.',
      { key },
    );
  }
  const current = currentId === undefined ? undefined : globals.find((item) => item.id === currentId);
  if (draft.secure && current?.secure !== true && draft.value?.trim() === "") {
    return translate("common.globalVariablesSettingsSection.secretIsRequired", "Type the secret value. A secret variable cannot be empty.");
  }
  if (current !== undefined && (current.secure === true) !== draft.secure && draft.value === undefined) {
    return translate(
      "common.globalVariablesSettingsSection.enterReplacementValue",
      "Enter a replacement value before changing secure mode.",
    );
  }
  return null;
}

function GlobalVariableFields({
  draft,
  keyPlaceholder,
  securePlaceholder,
  onKeyChange,
  onValueChange,
  onValueFocus,
  onDescriptionChange,
}: {
  draft: GlobalVariableDraft;
  keyPlaceholder?: string;
  securePlaceholder: string;
  onKeyChange: (value: string) => void;
  onValueChange: (value: string) => void;
  onValueFocus?: () => void;
  onDescriptionChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const valueLabelKey =
    draft.secure ? "common.globalVariablesSettingsSection.secretValue" : "common.globalVariablesSettingsSection.value";
  const valueLabel = t(valueLabelKey);
  const valuePlaceholder = draft.secure ? securePlaceholder : t("common.globalVariablesSettingsSection.value");

  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div>
        <label className="block text-xs font-medium text-foreground mb-1.5">
          {t("common.globalVariablesSettingsSection.key")}
        </label>
        <input
          value={draft.key}
          onChange={(event) => { onKeyChange(event.target.value); }}
          placeholder={keyPlaceholder}
          className={inputCls}
        />
      </div>
      <div>
        <label className="block text-xs font-medium text-foreground mb-1.5">{valueLabel}</label>
        <input
          type={draft.secure ? "password" : "text"}
          value={draft.value ?? ""}
          onChange={(event) => { onValueChange(event.target.value); }}
          onFocus={onValueFocus}
          placeholder={valuePlaceholder}
          className={inputCls}
        />
      </div>
      <div className="md:col-span-2">
        <label className="block text-xs font-medium text-foreground mb-1.5">
          {t("common.globalVariablesSettingsSection.description")}
        </label>
        <input
          value={draft.description}
          onChange={(event) => { onDescriptionChange(event.target.value); }}
          placeholder={t("common.globalVariablesSettingsSection.optionalDescription")}
          className={inputCls}
        />
      </div>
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

  const { status, saveError, schedule, cancel } = useDebouncedAutoSave({
    value: draft,
    onSave: (value) => onUpdate(globalVariable.id, value),
    enabled: expanded,
    validate: (value) => validateDraft(value, globals, globalVariable.id, t),
  });

  function editDraft(update: (current: GlobalVariableDraft) => GlobalVariableDraft) {
    const next = update(draft);
    onDraftChange(next);
    schedule(next);
  }

  const validationError = validateDraft(draft, globals, globalVariable.id, t);
  const activeError = validationError ?? saveError;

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
        <svg
          className={cn("h-4 w-4 text-muted-foreground shrink-0 transition-transform", expanded && "rotate-180")}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {expanded && (
        <div className="border-t border-border px-4 py-4 space-y-4">
          <GlobalVariableFields
            draft={draft}
            securePlaceholder={t(
              "common.globalVariablesSettingsSection.leaveBlankToKeepThe",
              "Leave blank to keep the saved value",
            )}
            onKeyChange={(key) => { editDraft((current) => ({ ...current, key })); }}
            onValueChange={(value) => { editDraft((current) => ({ ...current, value })); }}
            onValueFocus={() => {
              if ((globalVariable.secure === true) !== draft.secure && draft.value === undefined) {
                editDraft((current) => ({ ...current, value: "" }));
              }
            }}
            onDescriptionChange={(description) => { editDraft((current) => ({ ...current, description })); }}
          />

          <label className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={draft.secure}
              onChange={(event) => {
                editDraft((current) => ({
                  ...current,
                  secure: event.target.checked,
                  value: globalVariable.secure === true && !event.target.checked ? undefined : current.value,
                }));
              }}
            />
            {t("common.globalVariablesSettingsSection.secureValue")}
          </label>

          {activeError !== null && <p className="text-xs text-destructive">{activeError}</p>}

          <div className="flex items-center justify-between gap-3">
            <div data-tour="settings-global-variable-reference" className="text-xs text-muted-foreground">
              <span>{t("common.globalVariablesSettingsSection.useAs")} </span>
              <code className="text-foreground">{formatGlobalVariableReference(globalVariable.key)}</code>
              <span> · </span>
              <span className={status === "error" ? "text-destructive" : "text-muted-foreground"}>
                {t(SAVE_STATUS_KEYS[status])}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={async () => { if (await onDelete()) cancel(); }}
              disabled={isPendingDelete}
            >
              {t("common.actions.delete")}
            </Button>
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
  const [touched, setTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);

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
          onKeyChange={(key) => {
            setTouched(true);
            setDraft((current) => ({ ...current, key }));
          }}
          onValueChange={(value) => { setDraft((current) => ({ ...current, value })); }}
          onDescriptionChange={(description) => { setDraft((current) => ({ ...current, description })); }}
        />
        {(touched || submitted) && error !== null && <p className="text-sm text-destructive">{error}</p>}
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
                setSubmitted(true);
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

export function GlobalVariablesSettingsSection({
  id = "global-variables",
  className,
  title,
  description,
  pageTitle = false,
}: GlobalVariablesSettingsSectionProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { data: globals = [], isLoading, refetch } = useGlobalVariables();
  const createMutation = useCreateGlobalVariable();
  const updateMutation = useUpdateGlobalVariable();
  const deleteMutation = useDeleteGlobalVariable();
  const [creating, setCreating] = useState(false);
  const [createDraft, setCreateDraft] = useState<GlobalVariableDraft>(() => toDraft());
  const [drafts, setDrafts] = useState<Record<string, GlobalVariableDraft>>({});
  const [draftGlobals, setDraftGlobals] = useState<GlobalVariable[] | null>(null);

  if (!isLoading && draftGlobals !== globals) {
    setDraftGlobals(globals);
    setDrafts((current) => {
      const next = { ...current };
      for (const globalVariable of globals) {
        if (next[globalVariable.id] === undefined) next[globalVariable.id] = toDraft(globalVariable);
      }
      return Object.fromEntries(
        Object.entries(next).filter(([entryId]) => globals.some((item) => item.id === entryId)),
      );
    });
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
    const blocked = Object.entries(drafts).flatMap(([entryId, draft]) =>
      validateDraft(draft, globals, entryId, t) === null ? [] : [{ id: entryId, draft }],
    );
    const fresh = (await refetch()).data ?? [];
    for (const { id: entryId, draft } of blocked) {
      const current = fresh.find((item) => item.id === entryId);
      if (current === undefined || validateDraft(draft, fresh, entryId, t) !== null) continue;
      if (JSON.stringify(toDraft(current)) === JSON.stringify(draft)) continue;
      await updateGlobal(entryId, draft, false);
    }
    return fresh;
  };

  const updateGlobal = async (entryId: string, draft: GlobalVariableDraft, refresh = true) => {
    const trimmedDescription = draft.description.trim();
    const patch: Parameters<typeof updateMutation.mutateAsync>[0]["patch"] = {
      key: draft.key.trim(),
      secure: draft.secure,
    };
    if (trimmedDescription.length > 0) patch.description = trimmedDescription;
    if (draft.value !== undefined) patch.value = draft.value;
    await updateMutation.mutateAsync({ id: entryId, patch });
    if (refresh) await refreshGlobals();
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
      const trimmedDescription = createDraft.description.trim();
      const createPayload: Parameters<typeof createMutation.mutateAsync>[0] = {
        key: createDraft.key.trim(),
        secure: createDraft.secure,
      };
      if (trimmedDescription.length > 0) createPayload.description = trimmedDescription;
      if (createDraft.value !== undefined && createDraft.value.length > 0) createPayload.value = createDraft.value;
      await createMutation.mutateAsync(createPayload);
      cancelCreate();
      await refreshGlobals();
      toast({ title: t("common.globalVariablesSettingsSection.globalVariableCreated") });
    } catch (error) {
      toast({
        title: t("common.globalVariablesSettingsSection.failedToCreateGlobalVariable"),
        description: error instanceof Error ? error.message : t("common.globalVariablesSettingsSection.unknownError"),
        variant: "destructive",
      });
    }
  };

  const removeGlobal = async (globalVariable: GlobalVariable) => {
    try {
      await deleteMutation.mutateAsync(globalVariable.id);
      await refreshGlobals();
      toast({ title: t("common.globalVariablesSettingsSection.deletedVariable", { key: globalVariable.key }) });
      return true;
    } catch (error) {
      toast({
        title: t("common.globalVariablesSettingsSection.failedToDeleteGlobalVariable"),
        description: error instanceof Error ? error.message : t("common.globalVariablesSettingsSection.unknownError"),
        variant: "destructive",
      });
      return false;
    }
  };

  let globalsContent: ReactNode;
  if (isLoading) {
    globalsContent = (
      <div className="rounded-lg border border-border bg-card px-4 py-6 text-sm text-muted-foreground">
        {t("common.globalVariablesSettingsSection.loadingGlobalVariables", "Loading global variables…")}
      </div>
    );
  } else if (sortedGlobals.length === 0 && !creating) {
    globalsContent = (
      <SettingsEmptyState
        icon={Braces}
        title={t("common.globalVariablesSettingsSection.noGlobalVariablesSavedYet", "No global variables saved yet.")}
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
        onUpdate={(entryId, draft) => updateGlobal(entryId, draft)}
        onDelete={() => removeGlobal(globalVariable)}
        isPendingDelete={deleteMutation.isPending}
      />
    ));
  }

  return (
    <section id={id} data-tour="settings-global-variables" className={className}>
      <div className={cn("flex items-start justify-between gap-3", pageTitle ? "mb-6" : "mb-4")}>
        <div>
          <h2 className={pageTitle ? settingsPageTitleClass : settingsSectionTitleClass}>
            {title ?? t("navigation.navbar.globalVariables")}
          </h2>
          <p className={cn(pageTitle && "mt-1", settingsDescriptionClass)}>
            {description ?? t("common.globalVariablesSettingsSection.storeSharedRunbookValues")}
          </p>
        </div>
        {!creating && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setCreating(true);
              setCreateDraft(toDraft());
            }}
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
