import { useActionPermissions, useRunbookPermissions } from "../../services/context";
import { useCallback, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  History,
  Hourglass,
  MoreHorizontal,
  Play,
  SquarePen,
  Trash2,
  Upload,
} from "../../icons";
import { markHiddenCharacters } from "../../lib/mark-hidden-characters";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import type { RunbookRecord } from "../../services";
import { RUNBOOK_ICON_BUTTON_CLASS } from "./runbookButtonStyles";
import type { IdleTimeoutPreset, RunbookMetadataIssues, TranslationFn } from "./types";

const DESCRIPTION_TOGGLE_CLASS =
  "rounded-sm text-xs font-medium leading-[18px] text-foreground/80 underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const MENU_ITEM_CLASS = "gap-2 max-sm:min-h-11";
const LINE_BREAKS = /[\r\n]+/g;
const NO_MENU_ACTIONS: readonly RunbookHeaderMenuAction[] = [];

export type RunbookHeaderMenuAction = {
  id: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
};

type RunbookEditorHeaderProps = {
  runbook: RunbookRecord;
  metaIssues: RunbookMetadataIssues;
  currentTimeoutMinutes: number;
  currentTimeoutLabel: string;
  idleTimeoutPresets: readonly IdleTimeoutPreset[];
  onTitleChange: (value: string) => void;
  onTitleBlur: () => void;
  onDescriptionChange: (value: string) => void;
  onDescriptionBlur: () => void;
  onIdleTimeoutChange: (value: number) => void;
  onExport: () => void;
  onOpenResults: () => void;
  onRun: () => void;
  onDelete: () => void;
  onCreateRunbook: () => void;
  extraActions?: ReactNode;
  overflowActions?: readonly RunbookHeaderMenuAction[];
  t: TranslationFn;
};

function singleLine(value: string): string {
  return value.replace(LINE_BREAKS, " ");
}

function preventLineBreak(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
}

function AutoGrowTextarea({ className, mirrorClassName, value, ...props }: ComponentProps<"textarea"> & { mirrorClassName?: string }) {
  return (
    <span className="grid min-w-0">
      <textarea {...props} value={value} className={cn("col-start-1 row-start-1 min-w-0 resize-none", className)} />
      <span
        aria-hidden
        className={cn(
          "pointer-events-none invisible col-start-1 row-start-1 min-w-0 overflow-hidden whitespace-pre-wrap break-words",
          mirrorClassName ?? className,
        )}
      >
        {`${String(value ?? "")}\n`}
      </span>
    </span>
  );
}

function HeaderIconButton({
  label,
  tooltip,
  onClick,
  icon,
  dataTour,
  disabled = false,
}: {
  label: string;
  tooltip?: string;
  onClick: () => void;
  icon: ReactNode;
  dataTour?: string;
  disabled?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-tour={dataTour}
          onClick={onClick}
          aria-label={label}
          disabled={disabled}
          className={cn(RUNBOOK_ICON_BUTTON_CLASS, disabled && "disabled:cursor-not-allowed disabled:opacity-50")}
        >
          {icon}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{tooltip !== undefined && tooltip !== "" ? tooltip : label}</TooltipContent>
    </Tooltip>
  );
}

function IdleTimeoutPicker({
  currentTimeoutMinutes,
  currentTimeoutLabel,
  idleTimeoutPresets,
  onIdleTimeoutChange,
  t,
  disabledTitle,
}: Pick<
  RunbookEditorHeaderProps,
  "currentTimeoutMinutes" | "currentTimeoutLabel" | "idleTimeoutPresets" | "onIdleTimeoutChange" | "t"
> & {
  disabledTitle?: string;
}) {
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("runbooks.runbook.executionIdleTimeout")}
              disabled={disabledTitle !== undefined}
              title={disabledTitle}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-50 max-sm:h-11 [@media(pointer:coarse)]:h-10"
            >
              <Hourglass size={12} aria-hidden="true" />
              <span>
                <span className="[@container(max-width:27.99rem)]:sr-only">{t("runbooks.runbook.timeout")} </span>
                {currentTimeoutLabel}
              </span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{t("runbooks.runbook.executionIdleTimeout")}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-40">
        <div className="px-2 pb-1.5 pt-1 text-xs font-medium text-muted-foreground">
          {t("runbooks.runbook.idleTimeout")}
        </div>
        {idleTimeoutPresets.map((preset) => (
          <DropdownMenuItem
            key={preset.value}
            onSelect={() => { onIdleTimeoutChange(preset.value); }}
            className="flex items-center justify-between"
          >
            <span>{preset.label}</span>
            {currentTimeoutMinutes === preset.value && <Check size={12} />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RunbookOverflowMenu({
  onExport,
  onDelete,
  onOpenResults,
  onCreateRunbook,
  overflowActions,
  t,
  writeDisabledTitle,
}: Pick<RunbookEditorHeaderProps, "onExport" | "onDelete" | "onOpenResults" | "onCreateRunbook" | "t"> & {
  overflowActions: readonly RunbookHeaderMenuAction[];
  writeDisabledTitle?: string;
}) {
  const label = t("runbooks.runbook.moreRunbookActions");
  return (
    <DropdownMenu modal={false}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={label} data-tour="runbooks-more-btn" className={RUNBOOK_ICON_BUTTON_CLASS}>
              <MoreHorizontal size={15} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="min-w-52">
        <DropdownMenuItem onSelect={onOpenResults} className={cn(MENU_ITEM_CLASS, "sm:hidden")}>
          <History size={14} aria-hidden="true" />
          {t("runbooks.runbook.viewRunbookResultHistory")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={onCreateRunbook}
          disabled={writeDisabledTitle !== undefined}
          title={writeDisabledTitle}
          className={cn(MENU_ITEM_CLASS, "sm:hidden")}
        >
          <SquarePen size={14} aria-hidden="true" />
          {t("runbooks.runbook.newRunbook")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onExport} className={MENU_ITEM_CLASS}>
          <Upload size={14} aria-hidden="true" />
          {t("runbooks.runbook.exportRunbook")}
        </DropdownMenuItem>
        {overflowActions.map((action) => (
          <DropdownMenuItem key={action.id} onSelect={action.onSelect} className={MENU_ITEM_CLASS}>
            {action.icon}
            {action.label}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={onDelete}
          disabled={writeDisabledTitle !== undefined}
          title={writeDisabledTitle}
          className={cn(MENU_ITEM_CLASS, "text-destructive focus:bg-destructive/10 focus:text-destructive")}
        >
          <Trash2 size={14} aria-hidden="true" />
          {t("runbooks.runbook.deleteRunbook")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DescriptionField({
  value,
  onChange,
  onBlur,
  readOnly = false,
  t,
}: {
  value: string;
  onChange: (value: string) => void;
  onBlur: () => void;
  readOnly?: boolean;
  t: TranslationFn;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  const showPreview = !editing && value.length > 0;
  const shown = markHiddenCharacters(value);

  const previewRef = useCallback((mirror: HTMLSpanElement | null) => {
    if (mirror === null) return;
    const measure = () => {
      const preview = mirror.previousElementSibling;
      if (!(preview instanceof HTMLElement) || !preview.classList.contains("line-clamp-2")) return;
      setClamped(mirror.scrollHeight > preview.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const size = new ResizeObserver(measure);
    size.observe(mirror);
    const preview = mirror.previousElementSibling;
    if (preview instanceof HTMLElement) size.observe(preview);
    return () => { size.disconnect(); };
  }, []);

  return (
    <div className="relative mt-0.5">
      {showPreview && (
        <div className="relative">
          <p
            aria-hidden="true"
            title={expanded ? undefined : shown}
            onClick={() => { ref.current?.focus(); }}
            className={cn(
              "max-w-[48rem] cursor-text break-words text-sm leading-5 text-muted-foreground",
              !expanded && "line-clamp-2 max-sm:line-clamp-1",
            )}
          >
            {shown}
          </p>
          <span ref={previewRef} aria-hidden className="invisible absolute inset-x-0 top-0 -z-10 block max-w-[48rem] whitespace-pre-wrap break-words text-sm leading-5">{shown}</span>
          {!expanded && clamped && (
            <button
              type="button"
              aria-expanded={false}
              onClick={() => { setExpanded(true); }}
              className={cn(DESCRIPTION_TOGGLE_CLASS, "mt-0.5 max-sm:py-2")}
            >
              {t("runbooks.runbook.showFullDescription")}
            </button>
          )}
        </div>
      )}
      {showPreview && expanded && (
        <button
          type="button"
          aria-expanded
          onClick={() => { setExpanded(false); }}
          className={cn(DESCRIPTION_TOGGLE_CLASS, "mt-0.5 max-sm:py-2")}
        >
          {t("runbooks.runbook.showShortDescription")}
        </button>
      )}
      <AutoGrowTextarea
        ref={ref}
        rows={1}
        value={value}
        onChange={(event) => { onChange(singleLine(event.target.value)); }}
        onKeyDown={preventLineBreak}
        readOnly={readOnly}
        onFocus={() => { setEditing(true); }}
        onBlur={() => { setEditing(false); onBlur(); }}
        aria-label={t("runbooks.runbook.addADescription")}
        className={cn(
          "block max-h-10 w-full max-w-[48rem] overflow-hidden bg-transparent text-sm leading-5 text-muted-foreground outline-none placeholder:text-muted-foreground/70 focus:overflow-y-auto",
          showPreview && "sr-only",
        )}
        mirrorClassName={cn("max-h-10 max-w-[48rem] text-sm leading-5", showPreview && "hidden")}
        placeholder={t("runbooks.runbook.addADescription")}
      />
    </div>
  );
}

export function RunbookEditorHeader({
  runbook,
  metaIssues,
  currentTimeoutMinutes,
  currentTimeoutLabel,
  idleTimeoutPresets,
  onTitleChange,
  onTitleBlur,
  onDescriptionChange,
  onDescriptionBlur,
  onIdleTimeoutChange,
  onExport,
  onOpenResults,
  onRun,
  onDelete,
  onCreateRunbook,
  extraActions,
  overflowActions = NO_MENU_ACTIONS,
  t,
}: RunbookEditorHeaderProps) {
  const { canOperate, operatorTitle } = useActionPermissions();
  const runbookPermissions = useRunbookPermissions();
  const writeDisabledTitle = runbookPermissions.canWrite ? undefined : (runbookPermissions.writeTitle ?? "");
  const readOnly = !runbookPermissions.canWrite;
  const [editingTitle, setEditingTitle] = useState(false);
  const hasMetaIssue = metaIssues.titleIssue !== null || metaIssues.descriptionIssue !== null;

  return (
    <div
      data-tour="runbooks-editor-header"
      className="bs-page-header shrink-0 border-b border-border px-4 py-3 [container-type:inline-size]"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2.5">
        <div className="col-start-1 row-start-1 flex min-w-0 items-start gap-1.5">
          <div className="min-w-0 flex-1">
            <AutoGrowTextarea
              rows={1}
              value={editingTitle && !readOnly ? runbook.title : markHiddenCharacters(runbook.title)}
              onFocus={() => { setEditingTitle(true); }}
              onChange={(event) => { onTitleChange(singleLine(event.target.value)); }}
              onKeyDown={preventLineBreak}
              onBlur={() => { setEditingTitle(false); onTitleBlur(); }}
              readOnly={readOnly}
              title={writeDisabledTitle}
              aria-label={t("runbooks.runbook.runbookTitle")}
              className="block max-h-[48px] w-full overflow-hidden bg-transparent text-lg font-semibold leading-6 tracking-[-0.015em] text-foreground outline-none placeholder:text-muted-foreground focus:overflow-y-auto"
              mirrorClassName="max-h-[48px] text-lg font-semibold leading-6 tracking-[-0.015em]"
              placeholder={t("runbooks.runbook.runbookTitle")}
            />
            <DescriptionField
              value={runbook.description}
              onChange={onDescriptionChange}
              onBlur={onDescriptionBlur}
              readOnly={readOnly}
              t={t}
            />
          </div>
          {hasMetaIssue && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  role="img"
                  aria-label={t("runbooks.runbook.runbookMetadataWarning")}
                  className="mt-0.5 flex size-5 shrink-0 cursor-help items-center justify-center text-muted-foreground hover:text-foreground"
                >
                  <AlertTriangle size={16} aria-hidden="true" />
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom" align="start" className="max-w-xs">
                <p className="font-medium">{t("runbooks.runbook.botMayNotDetectThis")}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
                  {metaIssues.titleIssue !== null && <li>{metaIssues.titleIssue}</li>}
                  {metaIssues.descriptionIssue !== null && <li>{metaIssues.descriptionIssue}</li>}
                </ul>
              </TooltipContent>
            </Tooltip>
          )}
        </div>

        <div className="col-start-2 row-start-1 flex items-center justify-end">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                size="sm"
                data-tour="runbooks-run-btn"
                onClick={onRun}
                title={operatorTitle}
                disabled={!canOperate || runbook.actions.length === 0}
                aria-label={t("runbooks.runbook.runRunbook")}
                className="gap-1.5 px-3.5 font-semibold max-sm:h-11 max-sm:px-4 max-sm:text-sm [&_svg]:size-3.5"
              >
                <Play aria-hidden="true" className="fill-current" />
                {t("runbooks.runbook.run")}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("runbooks.runbook.runRunbook")}</TooltipContent>
          </Tooltip>
        </div>

        <div className="col-span-2 col-start-1 row-start-2 flex min-w-0 items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground [@container(max-width:27.99rem)]:hidden">
              {t("runbooks.runbooks.actionCount", { count: runbook.actions.length })}
            </span>
            <div role="group" aria-label={t("runbooks.runbook.executionSettings")} className="contents">
              <IdleTimeoutPicker
                currentTimeoutMinutes={currentTimeoutMinutes}
                currentTimeoutLabel={currentTimeoutLabel}
                idleTimeoutPresets={idleTimeoutPresets}
                onIdleTimeoutChange={onIdleTimeoutChange}
                disabledTitle={writeDisabledTitle}
                t={t}
              />
              {extraActions}
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <span className="contents max-sm:hidden">
              <HeaderIconButton
                label={t("runbooks.runbook.viewRunbookResultHistory")}
                onClick={onOpenResults}
                icon={<History size={14} aria-hidden="true" />}
                dataTour="runbooks-history-btn"
              />
              <HeaderIconButton
                label={t("runbooks.runbook.newRunbook")}
                tooltip={writeDisabledTitle}
                onClick={onCreateRunbook}
                icon={<SquarePen size={14} aria-hidden="true" />}
                dataTour="runbooks-new-btn"
                disabled={writeDisabledTitle !== undefined}
              />
            </span>
            <RunbookOverflowMenu
              onExport={onExport}
              onDelete={onDelete}
              onOpenResults={onOpenResults}
              onCreateRunbook={onCreateRunbook}
              overflowActions={overflowActions}
              writeDisabledTitle={writeDisabledTitle}
              t={t}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
