import { useTranslation } from "@bitsentry-ce/i18n";
import type { AgentLimitWindow } from "@bitsentry-ce/core/features/agent-usage";

const HOUR_MINUTES = 60;

/** Names a plan limit window the way the Limits view shows it, for example "Session · 5 hours" or "Weekly · Fable". */
export function useLimitWindowLabel(): (window: AgentLimitWindow) => string {
  const { t } = useTranslation();
  const span = (minutes: number) => {
    if (minutes % HOUR_MINUTES === 0) return t("usage.limits.hours", { count: minutes / HOUR_MINUTES });
    return t("usage.limits.minutes", { count: minutes });
  };
  return (window) => {
    let label = t("usage.limits.other");
    if (window.kind === "weekly") label = t("usage.limits.weekly");
    else if (window.kind === "monthly") label = t("usage.limits.monthly");
    else if (window.kind === "session" && window.windowMinutes !== null) {
      label = t("usage.limits.sessionWindow", { duration: span(window.windowMinutes) });
    } else if (window.kind === "session") label = t("usage.limits.session");
    else if (window.windowMinutes !== null) label = t("usage.limits.otherWindow", { duration: span(window.windowMinutes) });
    if (window.scope === undefined || window.scope === "") return label;
    return t("usage.limits.scoped", { label, scope: window.scope });
  };
}
