import { cn } from "../../lib/utils";
import type { LucideIcon } from "../../icons";
import type { ConnectorDescriptor, RunbookActionType } from "../../services";
import { Button } from "../../ui/button";
import { claimEscape, isUnhandledEscape } from "./actionDraftGuard";
import { StepDisclosure } from "./StepDisclosure";
import type { TranslationFn } from "./types";

/** A step type that the host offers, with its short name. */
export type StepTypeOption = { type: RunbookActionType; label: string; icon: LucideIcon };

const MAIN_CHOICES = [
  { type: "shell", titleKey: "runbooks.runbook.stepChoiceShell", hintKey: "runbooks.runbook.stepChoiceShellHint" },
  { type: "http", titleKey: "runbooks.runbook.stepChoiceHttp", hintKey: "runbooks.runbook.stepChoiceHttpHint" },
  { type: "llm", titleKey: "runbooks.runbook.stepChoiceLlm", hintKey: "runbooks.runbook.stepChoiceLlmHint" },
  { type: "connector", titleKey: "runbooks.runbook.stepChoiceConnector", hintKey: undefined },
] as const;
const MAIN_TYPES = new Set<RunbookActionType>(MAIN_CHOICES.map((choice) => choice.type));
const EXAMPLE_CONNECTOR_COUNT = 3;

type StepTypeChoicesProps = {
  options: readonly StepTypeOption[];
  connectors: readonly ConnectorDescriptor[];
  selected?: RunbookActionType;
  onChoose: (type: RunbookActionType) => void;
  t: TranslationFn;
};

function connectorExamples(connectors: readonly ConnectorDescriptor[], t: TranslationFn): string | undefined {
  if (connectors.length === 0) return undefined;
  const names = connectors.slice(0, EXAMPLE_CONNECTOR_COUNT).map((connector) => connector.name).join(", ");
  return connectors.length > EXAMPLE_CONNECTOR_COUNT ? t("runbooks.runbook.stepChoiceConnectorHint", { names }) : names;
}

function StepTypeButton({ icon: Icon, title, hint, selected, onClick }: {
  icon: LucideIcon;
  title: string;
  hint?: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={selected || undefined}
      onClick={onClick}
      className={cn(
        "flex items-start gap-3 rounded-lg border px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        selected ? "border-primary" : "border-border",
      )}
    >
      <Icon size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0">
        <span className="block text-sm font-medium text-foreground">{title}</span>
        {hint !== undefined && <span className="mt-0.5 block text-[13px] text-muted-foreground">{hint}</span>}
      </span>
    </button>
  );
}

/** The four plain choices for what a step does, with the host's other step types behind "More". */
export function StepTypeChoices({ options, connectors, selected, onChoose, t }: StepTypeChoicesProps) {
  const others = options.filter((option) => !MAIN_TYPES.has(option.type));
  return (
    <div data-tour="runbooks-action-types" className="space-y-4">
      <div className="grid gap-2.5 sm:grid-cols-2">
        {MAIN_CHOICES.map(({ type, titleKey, hintKey }) => {
          const option = options.find((item) => item.type === type);
          if (option === undefined) return null;
          return (
            <StepTypeButton
              key={type}
              icon={option.icon}
              title={t(titleKey)}
              hint={hintKey === undefined ? connectorExamples(connectors, t) : t(hintKey)}
              selected={type === selected}
              onClick={() => { onChoose(type); }}
            />
          );
        })}
      </div>
      {others.length > 0 && (
        <StepDisclosure
          label={t("runbooks.runbook.more")}
          hint={others.map((option) => option.label).join(", ")}
          labelClassName="text-[13px] font-medium text-foreground"
          initiallyOpen={others.some((option) => option.type === selected)}
        >
          <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
            {others.map(({ type, label, icon }) => (
              <StepTypeButton key={type} icon={icon} title={label} selected={type === selected} onClick={() => { onChoose(type); }} />
            ))}
          </div>
        </StepDisclosure>
      )}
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
  return (
    <section
      ref={focusCard}
      tabIndex={-1}
      aria-label={title}
      onKeyDown={(event) => { if (isUnhandledEscape(event)) { claimEscape(event); onCancel(); } }}
      className="mb-2 rounded-xl border border-primary/40 bg-card shadow-lg outline-none"
    >
      <div className="flex items-center gap-3 border-b border-border py-4 pl-[38px] pr-4">
        <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{index + 1}</span>
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      </div>
      <div className="p-4"><StepTypeChoices {...choices} /></div>
      <div className="flex justify-end border-t border-border px-4 py-3">
        <Button type="button" size="sm" variant="outline" onClick={onCancel}>{t("common.actions.cancel")}</Button>
      </div>
    </section>
  );
}
