// i18n-ignore-file -- scripted demo content for product tour preview
import { useTranslation } from "@bitsentry-ce/i18n";
import { ACTION_META, ACTION_TYPES, type SupportedActionType } from "../../desktop/runbook/actionHelpers";
import { StepTypeChoices } from "../../desktop/runbook/RunbookStepTypePicker";
import { cn } from "../../lib/utils";

/** The app's own step type chooser, so a tour page names the choices as the runbook editor does. */
export function TourStepTypeChoices({ selected, dataTour }: { selected: SupportedActionType; dataTour?: string }) {
  const { t } = useTranslation();
  const options = ACTION_TYPES.map((type) => ({ type, label: t(ACTION_META[type].labelKey), icon: ACTION_META[type].icon }));
  return <div data-tour={dataTour}><StepTypeChoices options={options} selected={selected} onChoose={() => undefined} t={t} /></div>;
}

export function TourField({
  label,
  value,
  type = "text",
  dataTour,
  muted = false,
  mono = false,
}: {
  label: string;
  value: string;
  type?: string;
  dataTour?: string;
  muted?: boolean;
  mono?: boolean;
}) {
  return (
    <label data-tour={dataTour} className="block space-y-1.5">
      <span
        className={cn(
          "block",
          muted ? "text-[10px] font-medium uppercase text-muted-foreground" : "text-sm text-muted-foreground",
        )}
      >
        {label}
      </span>
      <input
        readOnly
        type={type}
        value={value}
        className={cn(
          "w-full border border-border px-3 py-2 outline-none",
          muted ? "rounded-lg bg-muted/30" : "rounded-md bg-background",
          mono ? "font-mono text-xs" : "text-sm",
        )}
      />
    </label>
  );
}
