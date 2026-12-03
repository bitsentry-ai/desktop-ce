import { useCallback, useRef, useState, type Ref } from "react";
import { CheckIcon, ChevronRight, Loader2, Minus, X } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import { cn } from "../lib/utils";
import { Badge } from "../ui/badge";
import { ComposerQuestionCard, QuestionOption, QuestionPrimaryButton } from "./ComposerQuestionCard";
import { z } from "zod";

export const remediationFlowToneSchema = z.enum([
  "neutral",
  "success",
  "destructive",
]);

/** Success marks a finished fix and destructive a failed or rejected one; every other status is neutral. */
export type RemediationFlowTone = z.infer<typeof remediationFlowToneSchema>;

/** A short state shown on an option. A check badge, as a Wazuh check, has a dashed border to tell it apart. */
export interface RemediationFlowBadge {
  label: string;
  tone: RemediationFlowTone;
  check?: boolean;
}

export interface RemediationFlowOption {
  label: string;
  hint?: string;
  /** Shown below the other options with no number key, such as "New SSH connection". Keep it last. */
  pinned?: boolean;
  /** States shown at the end of the option, in order. */
  badges?: RemediationFlowBadge[];
}

export interface RemediationFlowRow {
  label: string;
  value: string;
  detail?: string;
  /** Opens the step that sets this value. */
  edit?: () => void;
}

export interface RemediationFlowButton {
  label: string;
  run: () => void;
  disabled?: boolean;
  danger?: boolean;
}

export interface RemediationKeyControls {
  root: HTMLDivElement | null;
  options: HTMLDivElement | null;
  dismiss: HTMLButtonElement | null;
  primary: HTMLButtonElement | null;
  compact: boolean;
}

/** What the composer needs to show one CVE remediation step. The host owns the steps; the card only shows them. */
export interface ComposerRemediationFlow {
  /** False after the engineer closes the card; the resume chip then shows above the composer. */
  open: boolean;
  close: () => void;
  resume: () => void;
  status: { tone: RemediationFlowTone; label: string };
  /** The finding this step is about, CVE id first. */
  context: string[];
  /** The position in the steps that collect input. Other steps show the status instead. */
  step?: { index: number; total: number };
  question?: string;
  options: RemediationFlowOption[];
  /** Compact shows one line for each option in a scroll box, for a list that can be long. */
  optionLayout?: "list" | "compact";
  /** How many saved items the options come from, shown next to the step in the compact layout. */
  count?: number;
  selected?: number;
  select: (index: number) => void;
  rows?: RemediationFlowRow[];
  /** Shown with a spinner while the fix runs. */
  running?: string;
  /** A neutral result, as a package that was already patched, changed nothing. */
  result?: { tone: RemediationFlowTone; title: string; detail?: string };
  notice?: string;
  details?: { label: string; text: string }[];
  error?: string | null;
  /** The text area holds this value. Steps without it hide the text area. */
  input?: { value: string; placeholder: string; onChange: (value: string) => void };
  back?: () => void;
  secondary?: RemediationFlowButton;
  primary?: RemediationFlowButton;
  submitting: boolean;
}

function StatusBadge({ status }: { status: ComposerRemediationFlow["status"] }) {
  return (
    <Badge variant={status.tone === "neutral" ? "secondary" : status.tone} className="shrink-0 whitespace-nowrap px-1.5 py-0 text-xs font-semibold">
      {status.label}
    </Badge>
  );
}

function OptionBadges({ badges }: { badges: RemediationFlowBadge[] | undefined }) {
  if (badges === undefined || badges.length === 0) return null;
  return (
    <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
      {badges.map((badge) => (
        <Badge
          key={badge.label}
          variant={badge.tone === "neutral" ? "secondary" : badge.tone}
          className={cn("whitespace-nowrap px-1.5 py-0 text-xs font-semibold", badge.check === true && "border-dashed border-foreground/25")}
        >
          {badge.label}
        </Badge>
      ))}
    </span>
  );
}

function isTextField(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLElement && target.closest('[contenteditable]:not([contenteditable="false"])') !== null;
}

/** The options with a number key, in order, by their index in `flow.options`. */
function keyedOptions(flow: ComposerRemediationFlow): number[] {
  return flow.options.flatMap((option, index) => (option.pinned === true ? [] : [index]));
}

/** ArrowUp and ArrowDown move the pick through the options with a number key, in the compact layout. */
export function moveRemediationSelection(flow: ComposerRemediationFlow, key: string, onSelected?: (index: number) => void): boolean {
  if (flow.optionLayout !== "compact" || flow.submitting || (key !== "ArrowUp" && key !== "ArrowDown")) return false;
  const keyed = keyedOptions(flow);
  if (keyed.length === 0) return false;
  const at = flow.selected === undefined ? -1 : keyed.indexOf(flow.selected);
  let next = Math.min(keyed.length - 1, at + 1);
  if (key === "ArrowUp") next = at < 0 ? 0 : Math.max(0, at - 1);
  const selected = keyed[next];
  flow.select(selected);
  onSelected?.(selected);
  return true;
}

/**
 * Shown above the composer while the remediation card is closed: the flow, its state and step, the question it waits
 * on, and a solid Resume button, so a remediation that waits on the engineer reads as the next step, not a quiet tag.
 */
export function RemediationResumeChip({ flow, disabled }: { flow: ComposerRemediationFlow; disabled: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="mb-2 flex max-w-full items-center gap-2.5 rounded-xl border border-border bg-muted/40 py-1.5 pl-3 pr-1.5 text-[13px] animate-in fade-in">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate font-semibold text-foreground">{t("common.incidents.remediation.title")}</span>
          <StatusBadge status={flow.status} />
          {flow.step !== undefined && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{`${String(flow.step.index)}/${String(flow.step.total)}`}</span>
          )}
        </div>
        {flow.step !== undefined && flow.question !== undefined && flow.question.length > 0 && (
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{flow.question}</p>
        )}
        {disabled && <p className="mt-0.5 text-xs font-medium text-foreground">{t("common.incidents.remediation.resumeBlocked")}</p>}
      </div>
      <button
        type="button"
        onClick={flow.resume}
        disabled={disabled}
        className={cn(
          "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-3 text-[13px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed max-sm:h-11 max-sm:px-4",
          disabled && "border border-border bg-background text-muted-foreground",
          !disabled && "bg-primary text-primary-foreground hover:bg-[hsl(var(--primary-hover))]",
        )}
      >
        {t("common.incidents.remediation.resume")}
        <ChevronRight size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

const QUIET_BUTTON = "h-8 whitespace-nowrap rounded-[10px] px-3 text-[13px] font-medium transition-colors disabled:opacity-50";

/** The step's buttons, in place of the send button. */
export function RemediationFlowButtons({ flow, beforeRun, primaryRef }: { flow: ComposerRemediationFlow; beforeRun: () => void; primaryRef: Ref<HTMLButtonElement> }) {
  const { t } = useTranslation();
  const { primary, secondary } = flow;
  return (
    <div className="flex items-center gap-1.5">
      {flow.back !== undefined && (
        <button type="button" onClick={() => { beforeRun(); flow.back?.(); }} disabled={flow.submitting} className={cn(QUIET_BUTTON, "text-muted-foreground hover:bg-accent hover:text-foreground")}>
          {t("common.incidents.remediation.back")}
        </button>
      )}
      {secondary !== undefined && (
        <button
          type="button"
          onClick={() => { beforeRun(); secondary.run(); }}
          disabled={flow.submitting || secondary.disabled === true}
          className={cn(QUIET_BUTTON, "border border-border bg-background hover:bg-accent")}
        >
          {secondary.label}
        </button>
      )}
      {primary !== undefined && (
        <QuestionPrimaryButton
          label={primary.label}
          run={() => { beforeRun(); primary.run(); }}
          disabled={flow.submitting || primary.disabled === true}
          submitting={flow.submitting}
          danger={primary.danger}
          buttonRef={primaryRef}
        />
      )}
    </div>
  );
}

/** A file path such as `/usr/lib/python3/dist-packages/...`: one word with slashes, long enough to push the rest off the line. */
function isPathItem(item: string): boolean {
  return item.includes("/") && !/\s/.test(item.trim());
}

/**
 * The finding as one muted line: the CVE id, then the package, the agent and the check. File paths go last, so a
 * long path is what the line cuts off and the agent stays readable.
 */
function ContextLine({ context }: { context: string[] }) {
  const [cveId, ...rest] = context;
  const ordered = [...rest.filter((item) => !isPathItem(item)), ...rest.filter(isPathItem)];
  // One line; the full finding (long package paths included) is in the tooltip.
  return (
    <p className="mt-0.5 truncate text-xs text-muted-foreground" title={[cveId, ...ordered].join(" · ")}>
      <span className="font-mono font-semibold text-foreground">{cveId}</span>
      {ordered.map((item) => ` · ${item}`).join("")}
    </p>
  );
}

/**
 * The options as one-line rows in a scroll box about four rows high, with pinned options below it. A fade at the
 * bottom shows while more rows are below, and the picked row scrolls into view.
 */
function CompactOptions({ flow, label, optionsRef }: { flow: ComposerRemediationFlow; label: string; optionsRef: Ref<HTMLDivElement> }) {
  const { t } = useTranslation();
  const [measurement, setMeasurement] = useState({ count: 0, more: false });
  const keyed = keyedOptions(flow);
  const more = keyed.length > 4 || (measurement.count === keyed.length && measurement.more);
  const pinned = flow.options.flatMap((option, index) => (option.pinned === true ? [index] : []));
  const searching = flow.input !== undefined && flow.input.value.trim() !== "";

  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const scroll = useCallback((element: HTMLDivElement) => {
    scrollElementRef.current = element;
    const check = () => { setMeasurement({ count: element.childElementCount, more: element.scrollHeight - element.scrollTop - element.clientHeight > 4 }); };
    element.addEventListener("scroll", check);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(check);
    observer?.observe(element);
    return () => {
      scrollElementRef.current = null;
      element.removeEventListener("scroll", check);
      observer?.disconnect();
    };
  }, []);

  const option = (index: number, keyIndex: number) => {
    const item = flow.options[index];
    return (
      <QuestionOption
        key={`${item.label}:${item.hint ?? ""}`}
        label={item.label}
        hint={item.hint}
        index={keyIndex}
        selected={flow.selected === index}
        disabled={flow.submitting}
        onSelect={() => {
          flow.select(index);
          scrollElementRef.current?.children[keyIndex]?.scrollIntoView({ block: "nearest" });
        }}
        compact
        pinned={item.pinned}
        trailing={<OptionBadges badges={item.badges} />}
      />
    );
  };
  return (
    <div role="group" aria-label={label} className="-mx-2.5 mt-1.5">
      {keyed.length === 0 && searching && <p className="px-3 py-2.5 text-[13px] text-muted-foreground">{t("common.incidents.remediation.noConnectionMatch")}</p>}
      {keyed.length > 0 && (
        <div ref={optionsRef} className="relative">
          <div ref={scroll} className="grid max-h-[8.5rem] gap-0.5 overflow-y-auto pr-0.5 [scrollbar-color:hsl(var(--border))_transparent] [scrollbar-width:thin]">
            {keyed.map((index, keyIndex) => option(index, keyIndex))}
          </div>
          <div
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-x-0 bottom-0 h-[34px] rounded-b-lg bg-gradient-to-b from-transparent to-primary/5 transition-opacity duration-150 dark:to-background",
              more ? "opacity-100" : "opacity-0",
            )}
          />
        </div>
      )}
      {pinned.length > 0 && <div className="mt-0.5 grid gap-0.5">{pinned.map((index) => option(index, -1))}</div>}
    </div>
  );
}

/**
 * One CVE remediation step above the composer text, built from the customer report card's parts. Number keys pick an
 * option and Enter runs the primary button while focus is outside a text field; Escape closes the card.
 */
// At most about a third of the visible height, so the conversation above stays readable; longer steps scroll here.
const STEP_SCROLL = "-mx-2.5 max-h-[min(34dvh,22rem)] overflow-y-auto overscroll-y-contain px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-primary/30 [scrollbar-color:hsl(var(--border))_transparent] [scrollbar-width:thin]";

const RESULT_TONES: Record<RemediationFlowTone, string> = {
  success: "bg-[hsl(var(--success)/0.12)] text-[hsl(var(--success-text))]",
  destructive: "bg-destructive/10 text-destructive",
  neutral: "bg-muted text-muted-foreground",
};

function ResultIcon({ tone }: { tone: RemediationFlowTone }) {
  if (tone === "success") return <CheckIcon size={16} aria-hidden="true" />;
  if (tone === "neutral") return <Minus size={16} aria-hidden="true" />;
  return <X size={16} aria-hidden="true" />;
}

function remediationHandlesTarget(controls: RemediationKeyControls, event: KeyboardEvent, outsideTarget: boolean): boolean {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return false;
  const target = event.target;
  if (target instanceof Element && target.closest('[role="dialog"]') !== null) return false;
  if (outsideTarget || target === controls.root?.ownerDocument.body || target === controls.root?.ownerDocument.documentElement) return true;
  return target instanceof Node && controls.root?.contains(target) === true;
}

function remediationOptionButtons(controls: RemediationKeyControls): HTMLButtonElement[] {
  return Array.from(controls.options?.querySelectorAll<HTMLButtonElement>("[aria-pressed]") ?? []);
}

function dismissRemediation(controls: RemediationKeyControls, event: KeyboardEvent): void {
  const dismiss = controls.dismiss;
  if (dismiss === null || dismiss.disabled) return;
  event.preventDefault();
  dismiss.click();
}

function runRemediationPrimary(controls: RemediationKeyControls, event: KeyboardEvent): void {
  const target = event.target;
  if (target instanceof HTMLButtonElement && !target.hasAttribute("aria-pressed")) return;
  const primary = controls.primary;
  if (primary === null || primary.disabled) return;
  event.preventDefault();
  primary.click();
}

function moveRemediationOption(step: HTMLDivElement, options: HTMLButtonElement[], event: KeyboardEvent): void {
  if (options.length === 0) return;
  const active = step.ownerDocument.activeElement;
  const focused = active instanceof HTMLButtonElement ? options.indexOf(active) : -1;
  const selected = options.findIndex((button) => button.getAttribute("aria-pressed") === "true");
  const at = focused >= 0 ? focused : selected;
  let next: number;
  if (event.key === "ArrowUp") next = Math.max(0, at < 0 ? 0 : at - 1);
  else next = Math.min(options.length - 1, at + 1);
  const option = options[next];
  if (option === undefined || option.disabled) return;
  event.preventDefault();
  option.click();
  option.scrollIntoView({ block: "nearest" });
}

function pickRemediationOption(options: HTMLButtonElement[], event: KeyboardEvent): void {
  const digit = Number.parseInt(event.key, 10);
  if (Number.isNaN(digit) || digit < 1 || digit > Math.min(options.length, 9)) return;
  const option = options[digit - 1];
  if (option === undefined || option.disabled) return;
  event.preventDefault();
  option.click();
  option.scrollIntoView({ block: "nearest" });
}

export function handleRemediationKeyDown(step: HTMLDivElement, controls: RemediationKeyControls, event: KeyboardEvent, outsideTarget = false): void {
  if (!remediationHandlesTarget(controls, event, outsideTarget)) return;
  if (event.key === "Escape") {
    dismissRemediation(controls, event);
    return;
  }
  if (isTextField(event.target)) return;
  const options = remediationOptionButtons(controls);
  if (event.key === "Enter") {
    runRemediationPrimary(controls, event);
    return;
  }
  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    if (!controls.compact) return;
    moveRemediationOption(step, options, event);
    return;
  }
  pickRemediationOption(options, event);
}

export function RemediationQuestionPanel({ flow, panelRef, optionsRef, compactOptionsRef, dismissRef }: { flow: ComposerRemediationFlow; panelRef: Ref<HTMLDivElement>; optionsRef: Ref<HTMLDivElement>; compactOptionsRef: Ref<HTMLDivElement>; dismissRef: Ref<HTMLButtonElement> }) {
  const { t } = useTranslation();
  const title = t("common.incidents.remediation.title");
  const compact = flow.optionLayout === "compact";
  const recordedOptionsRef = compact ? compactOptionsRef : optionsRef;
  const keyed = keyedOptions(flow);
  let step = <StatusBadge status={flow.status} />;
  if (flow.step !== undefined) {
    step = <span className="text-xs tabular-nums text-muted-foreground">{`${String(flow.step.index)}/${String(flow.step.total)}`}</span>;
  }
  let aside = step;
  if (compact && flow.count !== undefined) {
    aside = (
      <>
        {step}
        <Badge variant="secondary" className="shrink-0 whitespace-nowrap px-1.5 py-0 text-xs font-semibold">
          {t("common.incidents.remediation.savedCount", { count: flow.count })}
        </Badge>
      </>
    );
  }
  const pinned = flow.options.flatMap((option, index) => (option.pinned === true ? [index] : []));
  const renderOption = (index: number, keyIndex: number) => {
    const option = flow.options[index];
    return <QuestionOption
      key={`${option.label}:${option.hint ?? ""}`}
      label={option.label}
      hint={option.hint}
      index={keyIndex}
      selected={flow.selected === index}
      disabled={flow.submitting}
      onSelect={() => { flow.select(index); }}
      pinned={option.pinned}
      trailing={<OptionBadges badges={option.badges} />}
    />;
  };
  return (
    <ComposerQuestionCard label={title} aside={aside} close={{ label: t("common.incidents.remediation.close"), run: flow.close }} closeRef={dismissRef} divided={flow.input !== undefined}>
      {/* One bounded scroll for the whole step, so the card never pushes the composer and its buttons off screen. */}
      <div ref={panelRef} role="region" aria-label={`${title}: ${flow.status.label}`} tabIndex={0} className={STEP_SCROLL}>
        {flow.question !== undefined && <p className="text-sm text-foreground/90">{flow.question}</p>}
        {flow.context.length > 0 && <ContextLine context={flow.context} />}
        {compact && <CompactOptions flow={flow} label={flow.question ?? title} optionsRef={recordedOptionsRef} />}
        {!compact && flow.options.length > 0 && (
          <div role="group" aria-label={flow.question ?? title} className="mt-2.5 grid gap-1.5">
            {keyed.length > 0 && <div ref={recordedOptionsRef} className="grid gap-1.5">
              {keyed.map((index, keyIndex) => renderOption(index, keyIndex))}
            </div>}
            {pinned.length > 0 && <div className="grid gap-1.5">{pinned.map((index) => renderOption(index, -1))}</div>}
          </div>
        )}
        {flow.rows !== undefined && flow.rows.length > 0 && (
          <dl className="mt-2.5 overflow-hidden rounded-lg border border-border bg-muted/40 text-sm">
            {flow.rows.map((row) => (
              <div key={row.label} className="grid grid-cols-[8rem_1fr_auto] items-center gap-2 border-b border-border px-3 py-1.5 last:border-b-0">
                <dt className="text-xs text-muted-foreground">{row.label}</dt>
                <dd className="min-w-0 truncate">
                  {row.value}
                  {row.detail !== undefined && <span className="ml-1.5 text-xs text-muted-foreground">{row.detail}</span>}
                </dd>
                {row.edit !== undefined && (
                  <button
                    type="button"
                    onClick={row.edit}
                    disabled={flow.submitting}
                    aria-label={`${t("common.incidents.remediation.edit")} ${row.label}`}
                    className="text-xs font-medium text-primary hover:underline disabled:opacity-50 dark:text-primary"
                  >
                    {t("common.incidents.remediation.edit")}
                  </button>
                )}
                {row.edit === undefined && <span />}
              </div>
            ))}
          </dl>
        )}
        {flow.running !== undefined && (
          <p role="status" className="mt-2.5 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
            <Loader2 size={14} className="animate-spin text-primary" aria-hidden="true" />
            {flow.running}
          </p>
        )}
        {flow.result !== undefined && (
          <div className="mt-2 flex items-center gap-3">
            <span
              className={cn(
                "flex size-[30px] shrink-0 items-center justify-center rounded-full",
                RESULT_TONES[flow.result.tone],
              )}
            >
              <ResultIcon tone={flow.result.tone} />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-semibold">{flow.result.title}</p>
              {flow.result.detail !== undefined && <p className="truncate text-xs text-muted-foreground">{flow.result.detail}</p>}
            </div>
          </div>
        )}
        {flow.notice !== undefined && <p className="mt-2 text-xs text-muted-foreground">{flow.notice}</p>}
        {flow.details?.map((detail) => (
          <details key={detail.label} className="mt-2 text-xs">
            <summary className="cursor-pointer text-muted-foreground">{detail.label}</summary>
            <pre className="mt-1.5 whitespace-pre-wrap rounded-md bg-muted px-3 py-2 font-mono text-muted-foreground [overflow-wrap:anywhere]">{detail.text}</pre>
          </details>
        ))}
        {flow.error !== undefined && flow.error !== null && <p role="alert" className="mt-2 whitespace-pre-line text-xs text-destructive">{flow.error}</p>}
      </div>
    </ComposerQuestionCard>
  );
}
