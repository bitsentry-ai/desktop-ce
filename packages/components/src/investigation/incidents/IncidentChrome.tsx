import { Check } from "lucide-react";
import { statusPillBaseClass, statusToneClass } from "../../lib/plainText";
import { useTranslation } from "@bitsentry-ce/i18n";
import Navbar from "../../layout/Navbar";
import TopBar from "../../layout/TopBar";
import { cn } from "../../lib/utils";
import type { AgentSessionState } from "../../chat/types";

// ─── Status pill ──────────────────────────────────────────────────────────────

const SCOPED_STATUS_KEYS: Record<AgentSessionState, string> = {
  IDLE: "common.incidentDetail.incidentIdle",
  RUNNING: "common.incidentDetail.incidentRunning",
  COMPLETED: "common.incidentDetail.incidentCompleted",
  FAILED: "common.incidentDetail.incidentFailed",
  CANCELLED: "common.incidentDetail.incidentCancelled",
};

/**
 * `interrupted`: the last turn stopped because the app closed, which the saved state cannot tell from a stop or a failure.
 * `quiet`: in lists, a completed incident reads as a green check and label rather than a filled pill, so the filled
 * pills that remain mark incidents that need attention.
 * `scoped`: in an incident's header the label names its scope ("Incident completed"), so it never reads as the state
 * of the latest reply.
 * `needsInput`: the last turn ended by asking the engineer to approve a call. It stays until the
 * next message, also after a decision that failed, because the engineer then has to ask again.
 */
export function StatusPill({ state, interrupted = false, quiet = false, scoped = false, needsInput = false }: { state: AgentSessionState; interrupted?: boolean; quiet?: boolean; scoped?: boolean; needsInput?: boolean }) {
  const { t } = useTranslation();
  if (needsInput) {
    return <span className={cn(statusPillBaseClass, statusToneClass.running)}>{t("navigation.navbar.incidentStatus.needsInput")}</span>;
  }
  if (interrupted && (state === "CANCELLED" || state === "FAILED")) {
    return (
      <span className={cn(statusPillBaseClass, statusToneClass.neutral)}>
        {t("common.incidents.statusInterrupted")}
      </span>
    );
  }
  const map: Record<AgentSessionState, { label: string; cls: string }> = {
    IDLE: {
      label: t("common.incidents.statusIdle"),
      cls: statusToneClass.neutral,
    },
    RUNNING: {
      label: t("common.incidents.statusRunning"),
      cls: statusToneClass.running,
    },
    COMPLETED: {
      label: t("common.incidents.statusCompleted"),
      cls: statusToneClass.success,
    },
    FAILED: {
      label: t("common.incidents.statusFailed"),
      cls: statusToneClass.danger,
    },
    CANCELLED: {
      label: t("common.incidents.statusCancelled"),
      cls: statusToneClass.neutral,
    },
  };

  const { cls } = map[state];
  const label = scoped ? t(SCOPED_STATUS_KEYS[state]) : map[state].label;
  if (quiet && state === "COMPLETED") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
        <Check size={14} strokeWidth={2.5} aria-hidden="true" className="text-[hsl(var(--success-text))]" />
        {label}
      </span>
    );
  }
  return (
    <span className={cn(statusPillBaseClass, cls)}>
      {label}
    </span>
  );
}

// ─── Shell shared by both views ───────────────────────────────────────────────

export function PageShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-screen overflow-hidden">
      <Navbar />
      <div className="flex flex-1 flex-col overflow-hidden">
        <TopBar />
        {children}
      </div>
    </div>
  );
}
