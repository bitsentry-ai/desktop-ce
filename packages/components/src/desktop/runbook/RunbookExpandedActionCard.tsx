import type { RunbookLogFilterPreviewResult } from "@bitsentry-ce/core/features/runbooks";
import type { ReactNode, Ref } from "react";
import { useCallback, useRef, useState } from "react";
import { Check, GripVertical, Loader2, Trash2 } from "../../icons";
import { cn } from "../../lib/utils";
import type {
  GlobalVariable,
  ConnectorDescriptor,
  RunbookActionParameter,
  RunbookActionRecord,
  RunbookHttpHeader,
  RunbookHttpMethod,
  RunbookLlmProviderKey,
} from "../../services";
import { useRunbookPermissions } from "../../services/context";
import { RunbookActionAdvancedSections } from "./RunbookActionAdvancedSections";
import type { ActionMeta, SupportedActionType } from "./actionHelpers";
import { STEP_LINK_CLASS, type LlmModelOption } from "./RunbookActionFieldShared";
import { RunbookActionTypeFields } from "./RunbookActionTypeFields";
import { StepTypeChoices, type StepTypeOption } from "./RunbookStepTypePicker";
import { claimEscape, isUnhandledEscape, saveBlockedReasonKey } from "./actionDraftGuard";
import type { TranslationFn } from "./types";


function recordExternalTitleRef(ref: Ref<HTMLInputElement> | undefined, node: HTMLInputElement | null): void {
  if (typeof ref === "function") ref(node);
  else if (ref !== undefined && ref !== null) ref.current = node;
}

function useTitleInputRef(externalRef?: Ref<HTMLInputElement>) {
  const internalRef = useRef<HTMLInputElement>(null);
  const ref = useCallback((node: HTMLInputElement | null) => {
    internalRef.current = node;
    recordExternalTitleRef(externalRef, node);
  }, [externalRef]);
  const focus = useCallback(() => {
    internalRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    internalRef.current?.focus({ preventScroll: true });
  }, []);
  return { ref, focus };
}

type RunbookExpandedActionCardProps = {
  action: RunbookActionRecord;
  index: number;
  expandedCardRef: Ref<HTMLDivElement>;
  typeOptions: readonly StepTypeOption[];
  actionMeta: Record<SupportedActionType, ActionMeta>;
  titlePlaceholder: string;
  canSaveAction: boolean;
  headers: RunbookHttpHeader[];
  httpMethods: RunbookHttpMethod[];
  httpBodyPlaceholder: string;
  httpBodyValue: string;
  isGetHttpMethod: boolean;
  llmModelOptions: LlmModelOption[];
  llmProviderHint: string;
  llmProviderLabelsByKey: Partial<Record<RunbookLlmProviderKey, string>>;
  modelBorderClass: string;
  modelDropdownOpen: boolean;
  modelDropdownRef: Ref<HTMLDivElement>;
  onModelDropdownOpenChange: (open: boolean) => void;
  errorSourceOptions: Array<{ id: string; label: string }>;
  errorSourcesLoading: boolean;
  connectorDescriptors: ConnectorDescriptor[];
  connectorsLoading: boolean;
  isMissingErrorSource: boolean;
  sourceHelpClass: string;
  sourceHelpText: string;
  sourcePlaceholderText: string;
  sourceSelectClass: string;
  sourceSelectValue: string;
  parameters: RunbookActionParameter[];
  parameterErrors: string[];
  globalVariables: GlobalVariable[];
  logFilterErrors: string[];
  logFilterPreview: RunbookLogFilterPreviewResult;
  logFilterSample: string;
  logFilterToggleText: string;
  onCollapse: () => void;
  draftDirty?: boolean;
  unsavedNudge?: number;
  saving?: boolean;
  onDiscardDraft?: () => void;
  onActionChange: (action: RunbookActionRecord) => void;
  onLogFilterSampleChange: (value: string) => void;
  onDeleteAction: (actionId: string) => void;
  onSaveAction: (actionId: string) => void;
  t: TranslationFn;
};

export type RunbookExpandedActionCardShellProps = {
  action: RunbookActionRecord;
  index: number;
  expandedCardRef: Ref<HTMLDivElement>;
  titleInputRef?: Ref<HTMLInputElement>;
  titlePlaceholder?: string;
  canSaveAction: boolean;
  typeOptions: readonly StepTypeOption[];
  connectors: readonly ConnectorDescriptor[];
  children: ReactNode;
  collapse: () => void;
  onActionChange: (action: RunbookActionRecord) => void;
  onDeleteAction: (actionId: string) => void;
  onSaveAction: (actionId: string) => void;
  draftDirty?: boolean;
  unsavedNudge?: number;
  saving?: boolean;
  onDiscardDraft?: () => void;
  t: TranslationFn;
};

function DraftStatus({
  draftDirty,
  unsavedNudge,
  onDiscardDraft,
  t,
}: {
  draftDirty: boolean;
  unsavedNudge: number;
  onDiscardDraft?: () => void;
  t: (key: string) => string;
}) {
  if (!draftDirty || onDiscardDraft === undefined) return null;
  return (
    <span
      key={unsavedNudge}
      role="status"
      data-testid="runbook-unsaved-draft"
      className={cn(
        "flex items-center gap-2 text-xs",
        unsavedNudge > 0 ? "animate-in fade-in-0 font-medium text-foreground duration-300" : "text-muted-foreground",
      )}
    >
      {t(unsavedNudge > 0 ? "runbooks.runbook.unsavedChangesNudge" : "runbooks.runbook.unsavedChanges")}
      <span aria-hidden="true">·</span>
      <button
        type="button"
        onClick={onDiscardDraft}
        className="rounded-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 max-sm:py-2"
      >
        {t("runbooks.runbook.discardChanges")}
      </button>
    </span>
  );
}

function SaveBlockedHint({
  reason,
  onFocusTitle,
  t,
}: {
  reason: string | null;
  onFocusTitle: () => void;
  t: (key: string) => string;
}) {
  if (reason === null) return null;
  if (reason === "runbooks.runbook.saveNeedsTitle") {
    return (
      <button
        type="button"
        data-testid="runbook-save-blocked"
        onClick={onFocusTitle}
        className="rounded-sm text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 max-sm:py-2"
      >
        {t(reason)}
      </button>
    );
  }
  return <span data-testid="runbook-save-blocked" className="text-xs text-muted-foreground">{t(reason)}</span>;
}

function CardFooter({
  action,
  canWrite,
  writeTitle,
  canSaveAction,
  draftDirty,
  unsavedNudge,
  saving,
  deleteLabel,
  onFocusTitle,
  onDiscardDraft,
  onDelete,
  onDone,
  t,
}: {
  action: Pick<RunbookActionRecord, "title">;
  canWrite: boolean;
  writeTitle?: string;
  canSaveAction: boolean;
  draftDirty: boolean;
  unsavedNudge: number;
  saving: boolean;
  deleteLabel: string;
  onFocusTitle: () => void;
  onDiscardDraft?: () => void;
  onDelete: () => void;
  onDone: () => void;
  t: (key: string) => string;
}) {
  const reason = saveBlockedReasonKey(action, canSaveAction);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-xl border-t border-border bg-card px-4 py-3 sm:sticky sm:bottom-0 sm:z-10">
      {canWrite && (
        <button
          onClick={onDelete}
          className="flex items-center gap-1.5 rounded-lg border border-destructive/20 px-3 py-1.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10"
        >
          <Trash2 size={11} />
          {deleteLabel}
        </button>
      )}
      {!canWrite && <span className="text-xs text-muted-foreground">{writeTitle}</span>}
      <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
        {canWrite && (
          <DraftStatus
            draftDirty={draftDirty}
            unsavedNudge={unsavedNudge}
            onDiscardDraft={onDiscardDraft}
            t={t}
          />
        )}
        {canWrite && <SaveBlockedHint reason={reason} onFocusTitle={onFocusTitle} t={t} />}
        <button
          type="button"
          onClick={onDone}
          disabled={(canWrite && !canSaveAction) || saving}
          aria-busy={saving}
          className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-[hsl(var(--primary-hover))] disabled:opacity-40 aria-busy:opacity-70"
        >
          {saving ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : <Check size={11} aria-hidden="true" />}
          {t(saving ? "common.actions.saving" : "common.actions.done")}
        </button>
      </div>
    </div>
  );
}

export function RunbookExpandedActionCardShell({
  action,
  index,
  expandedCardRef,
  titleInputRef: externalTitleInputRef,
  titlePlaceholder,
  canSaveAction,
  typeOptions,
  connectors,
  children,
  collapse,
  onActionChange,
  onDeleteAction,
  onSaveAction,
  draftDirty = false,
  unsavedNudge = 0,
  saving = false,
  onDiscardDraft,
  t,
}: RunbookExpandedActionCardShellProps) {
  const { canWrite, writeTitle } = useRunbookPermissions();
  const { ref: titleInputRef, focus: focusTitle } = useTitleInputRef(externalTitleInputRef);
  const [changingType, setChangingType] = useState(false);
  const typeLabel = typeOptions.find((option) => option.type === action.type)?.label ?? t("runbooks.runbook.actionTypeUnsupported");
  return (
    <div
      ref={expandedCardRef}
      data-tour="runbooks-action-card"
      onKeyDown={(event) => { if (isUnhandledEscape(event)) { claimEscape(event); collapse(); } }}
      className="mb-0 rounded-xl border border-primary/40 bg-card shadow-lg"
    >
      <div className="flex items-center gap-3 border-b border-border px-4 py-3">
        <GripVertical size={14} className="shrink-0 cursor-grab text-muted-foreground/40 active:cursor-grabbing" />
        <span className="w-4 shrink-0 text-center text-xs font-mono text-muted-foreground/40 tabular-nums">
          {index + 1}
        </span>
        <div className="min-w-0 flex-1">
          <input
            ref={titleInputRef}
            type="text"
            value={action.title}
            onChange={(event) => { onActionChange({ ...action, title: event.target.value }); }}
            readOnly={!canWrite || saving}
            data-step-title=""
            title={canWrite ? undefined : writeTitle}
            className="w-full bg-transparent text-sm font-semibold outline-none placeholder:font-normal placeholder:text-muted-foreground/50"
            placeholder={titlePlaceholder ?? t("runbooks.runbooks.untitledAction")}
          />
          <p className="mt-0.5 flex items-center gap-2 text-[13px] text-muted-foreground">
            {typeLabel}
            {canWrite && (
              <button
                type="button"
                disabled={saving}
                aria-expanded={changingType}
                onClick={() => { setChangingType(!changingType); }}
                className={STEP_LINK_CLASS}
              >
                {t("runbooks.runbook.changeType")}
              </button>
            )}
          </p>
        </div>
      </div>
      <fieldset
        disabled={!canWrite || saving}
        title={canWrite ? undefined : writeTitle}
        className="m-0 min-w-0 space-y-4 border-0 p-4"
      >
        {changingType && (
          <StepTypeChoices
            options={typeOptions}
            connectors={connectors}
            selected={action.type}
            onChoose={(type) => {
              setChangingType(false);
              if (type !== action.type) onActionChange({ ...action, type });
            }}
            t={t}
          />
        )}
        <div className={cn("space-y-4", changingType && "hidden")}>{children}</div>
      </fieldset>
      <CardFooter
        action={action}
        canWrite={canWrite}
        writeTitle={writeTitle}
        canSaveAction={canSaveAction}
        draftDirty={draftDirty}
        unsavedNudge={unsavedNudge}
        saving={saving}
        deleteLabel={t("runbooks.runbooks.deleteAction")}
        onFocusTitle={focusTitle}
        onDiscardDraft={onDiscardDraft}
        onDelete={() => { onDeleteAction(action.id); }}
        onDone={() => { if (canWrite) onSaveAction(action.id); else collapse(); }}
        t={t}
      />
    </div>
  );
}

function focusInput(input: HTMLInputElement | null) {
  input?.focus();
}

export function RunbookExpandedActionCard({
  action,
  index,
  expandedCardRef,
  typeOptions,
  actionMeta,
  titlePlaceholder,
  canSaveAction,
  headers,
  httpMethods,
  httpBodyPlaceholder,
  httpBodyValue,
  isGetHttpMethod,
  llmModelOptions,
  llmProviderHint,
  llmProviderLabelsByKey,
  modelBorderClass,
  modelDropdownOpen,
  modelDropdownRef,
  onModelDropdownOpenChange,
  errorSourceOptions,
  errorSourcesLoading,
  connectorDescriptors,
  connectorsLoading,
  isMissingErrorSource,
  sourceHelpClass,
  sourceHelpText,
  sourcePlaceholderText,
  sourceSelectClass,
  sourceSelectValue,
  parameters,
  parameterErrors,
  globalVariables,
  logFilterErrors,
  logFilterPreview,
  logFilterSample,
  logFilterToggleText,
  onCollapse,
  draftDirty = false,
  unsavedNudge = 0,
  saving = false,
  onDiscardDraft,
  onActionChange,
  onLogFilterSampleChange,
  onDeleteAction,
  onSaveAction,
  t,
}: RunbookExpandedActionCardProps) {
  return (
    <RunbookExpandedActionCardShell
      action={action}
      index={index}
      expandedCardRef={expandedCardRef}
      titleInputRef={focusInput}
      titlePlaceholder={t(titlePlaceholder)}
      canSaveAction={canSaveAction}
      typeOptions={typeOptions}
      connectors={connectorDescriptors}
      collapse={onCollapse}
      onActionChange={onActionChange}
      onDeleteAction={onDeleteAction}
      onSaveAction={onSaveAction}
      draftDirty={draftDirty}
      unsavedNudge={unsavedNudge}
      saving={saving}
      onDiscardDraft={onDiscardDraft}
      t={t}
    >
      <RunbookActionTypeFields
        action={action}
        actionMeta={actionMeta}
        httpMethods={httpMethods}
        headers={headers}
        httpBodyPlaceholder={httpBodyPlaceholder}
        httpBodyValue={httpBodyValue}
        isGetHttpMethod={isGetHttpMethod}
        llmModelOptions={llmModelOptions}
        llmProviderHint={llmProviderHint}
        llmProviderLabelsByKey={llmProviderLabelsByKey}
        modelBorderClass={modelBorderClass}
        modelDropdownOpen={modelDropdownOpen}
        modelDropdownRef={modelDropdownRef}
        onModelDropdownOpenChange={onModelDropdownOpenChange}
        errorSourceOptions={errorSourceOptions}
        errorSourcesLoading={errorSourcesLoading}
        connectorDescriptors={connectorDescriptors}
        connectorsLoading={connectorsLoading}
        isMissingErrorSource={isMissingErrorSource}
        sourceHelpClass={sourceHelpClass}
        sourceHelpText={sourceHelpText}
        sourcePlaceholderText={sourcePlaceholderText}
        sourceSelectClass={sourceSelectClass}
        sourceSelectValue={sourceSelectValue}
        onActionChange={onActionChange}
        t={t}
      />
      <RunbookActionAdvancedSections
        action={action}
        connectorDescriptors={connectorDescriptors}
        parameters={parameters}
        parameterErrors={parameterErrors}
        globalVariables={globalVariables}
        logFilterErrors={logFilterErrors}
        logFilterPreview={logFilterPreview}
        logFilterSample={logFilterSample}
        logFilterToggleText={logFilterToggleText}
        onActionChange={onActionChange}
        onLogFilterSampleChange={onLogFilterSampleChange}
        t={t}
      />
    </RunbookExpandedActionCardShell>
  );
}
