import { Link } from "react-router-dom";
import { Gauge } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import { cn } from "../lib/utils";
import { EMPTY_PANEL_CLASS } from "../page/page-classes";
import { Button } from "../ui/button";

interface UsageFirstRunProps {
  onTurnOn: () => void;
  busy: boolean;
  /** False when no coding agent is installed, so there is nothing to turn on. */
  canTurnOn: boolean;
  /** True when OpenCode is among the agents turning on, which reads the OpenCode key for its plan limits. */
  includesOpenCode: boolean;
  error: string | null;
}

/** Shown instead of empty charts while usage access is off for every coding agent. */
export function UsageFirstRun({ onTurnOn, busy, canTurnOn, includesOpenCode, error }: UsageFirstRunProps) {
  const { t } = useTranslation();
  return (
    <section
      aria-labelledby="usage-first-run-title"
      data-tour="usage-first-run"
      className={cn(EMPTY_PANEL_CLASS, "mt-5 flex flex-col items-center px-6 text-center")}
    >
      <span className="mb-3 flex size-10 items-center justify-center rounded-xl bg-muted text-muted-foreground" aria-hidden="true">
        <Gauge size={18} />
      </span>
      <h2 id="usage-first-run-title" className="text-base font-semibold">
        {t("usage.firstRun.title")}
      </h2>
      <p className="mt-1.5 max-w-md text-sm text-muted-foreground">{t("usage.firstRun.body")}</p>
      {includesOpenCode && <p className="mt-1.5 max-w-md text-sm text-muted-foreground">{t("usage.firstRun.openCodeKey")}</p>}
      {!canTurnOn && <p className="mt-3 text-sm text-muted-foreground">{t("usage.firstRun.noneInstalled")}</p>}
      {error !== null && (
        <p role="alert" className="mt-3 text-sm text-[hsl(var(--destructive-text))]">
          {error}
        </p>
      )}
      <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
        <Button onClick={onTurnOn} disabled={busy || !canTurnOn} aria-busy={busy}>
          {t("usage.firstRun.turnOn")}
        </Button>
        <Link
          to="/app-settings#coding-agents"
          className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {t("usage.firstRun.choose")}
        </Link>
      </div>
    </section>
  );
}
