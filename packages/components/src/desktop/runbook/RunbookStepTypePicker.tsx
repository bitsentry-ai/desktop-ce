import { useState } from "react";
import { ChevronDown, X } from "lucide-react";
import { cn } from "../../lib/utils";
import type { LucideIcon } from "../../icons";
import type { RunbookActionType } from "../../services";
import { claimEscape, isUnhandledEscape } from "./actionDraftGuard";
import type { TranslationFn } from "./types";

/** A step type that the host offers, with its short name. */
export type StepTypeOption = { type: RunbookActionType; label: string; icon: LucideIcon };

const MAIN_CHOICES = [
  { type: "shell", titleKey: "runbooks.runbook.stepChoiceShell" },
  { type: "http", titleKey: "runbooks.runbook.stepChoiceHttp" },
  { type: "llm", titleKey: "runbooks.runbook.stepChoiceLlm" },
  { type: "connector", titleKey: "runbooks.runbook.stepChoiceConnector" },
] as const;
const MAIN_TYPES = new Set<RunbookActionType>(MAIN_CHOICES.map((choice) => choice.type));
const CHIP_CLASS =
  "inline-flex h-8 items-center rounded-md border text-sm font-medium transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 max-sm:h-11";

type StepTypeChoicesProps = {
  options: readonly StepTypeOption[];
  selected?: RunbookActionType;
  onChoose: (type: RunbookActionType) => void;
  t: TranslationFn;
};

/** One row with the four plain choices for what a step does. "More" shows the host's other step types after them. */
export function StepTypeChoices({ options, selected, onChoose, t }: StepTypeChoicesProps) {
  const main = MAIN_CHOICES.flatMap(({ type, titleKey }) => {
    const option = options.find((item) => item.type === type);
    return option === undefined ? [] : [{ ...option, label: t(titleKey) }];
  });
  const others = options.filter((option) => !MAIN_TYPES.has(option.type));
  const [showOthers, setShowOthers] = useState(others.some((option) => option.type === selected));
  const chip = ({ type, label, icon: Icon }: StepTypeOption) => (
    <button
      key={type}
      type="button"
      aria-current={type === selected || undefined}
      onClick={() => { onChoose(type); }}
      className={cn(CHIP_CLASS, "gap-2 px-2.5 text-foreground", type === selected ? "border-primary" : "border-border")}
    >
      <Icon size={16} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      {label}
    </button>
  );
  return (
    <div data-tour="runbooks-action-types" className="flex flex-wrap gap-2">
      {main.map(chip)}
      {others.length > 0 && (
        <button
          type="button"
          aria-expanded={showOthers}
          onClick={() => { setShowOthers(!showOthers); }}
          className={cn(CHIP_CLASS, "gap-1 border-transparent px-2 text-muted-foreground")}
        >
          {t("runbooks.runbook.more")}
          <ChevronDown size={14} aria-hidden="true" className={cn("transition-transform", showOthers && "rotate-180")} />
        </button>
      )}
      {showOthers && others.map(chip)}
    </div>
  );
}

function focusCard(card: HTMLElement | null) {
  card?.focus({ preventScroll: true });
  card?.scrollIntoView({ block: "nearest" });
}

/** Asks what a new step should do. Nothing is added to the runbook until the user chooses. */
export function NewStepCard({ index, onCancel, ...choices }: StepTypeChoicesProps & { index: number; onCancel: () => void }) {
  const { t } = choices;
  const title = t("runbooks.runbook.stepChoiceTitle");
  const cancel = t("common.actions.cancel");
  return (
    <section
      ref={focusCard}
      tabIndex={-1}
      aria-label={title}
      onKeyDown={(event) => { if (isUnhandledEscape(event)) { claimEscape(event); onCancel(); } }}
      className="mb-2 rounded-xl border border-primary/40 bg-card shadow-lg outline-none"
    >
      <div className="flex items-center gap-3 py-2.5 pl-[38px] pr-2.5">
        <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{index + 1}</span>
        <h3 className="min-w-0 flex-1 text-sm font-semibold text-foreground">{title}</h3>
        <button
          type="button"
          aria-label={cancel}
          title={cancel}
          onClick={onCancel}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 max-sm:size-11"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="pb-4 pl-[70px] pr-4 max-sm:pl-4"><StepTypeChoices {...choices} /></div>
    </section>
  );
}
