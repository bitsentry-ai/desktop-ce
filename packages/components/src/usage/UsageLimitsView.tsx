import type { ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { useFormatters, useTranslation } from "@bitsentry-ce/i18n";
import type {
  AgentLimitWindow,
  AgentLimitsReport,
  AgentProviderKey,
  AgentProviderLimits,
} from "@bitsentry-ce/core/features/agent-usage";
import { getProviderLogo } from "../chat/ProviderLogos";
import { cn } from "../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { agentNoticeText } from "./agent-notice-text";
import { getCodingAgent } from "../settings/codingAgentRegistry";
import { isLimitNearCap, limitWindowElapsedPercent, limitWindowLeftPercent, limitWindowRemainingMs } from "./agent-limit-window";
import { useUsageFormatters } from "./use-usage-formatters";
import { useLimitWindowLabel } from "./use-limit-window-label";

function renderAgentLogo(provider: AgentProviderKey): ReactNode {
  const Logo = getProviderLogo(provider);
  if (Logo === null) return null;
  return <Logo size={15} />;
}

function AgentLogo({ provider, muted }: { provider: AgentProviderKey; muted: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn("flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted", muted && "opacity-50")}
    >
      {renderAgentLogo(provider)}
    </span>
  );
}

function LimitWindowRow({ window, label, nowMs }: { window: AgentLimitWindow; label: string; nowMs: number }) {
  const { t } = useTranslation();
  const { percent, dateTime } = useFormatters();
  const formatters = useUsageFormatters();
  const hot = isLimitNearCap(window);
  const fill = limitWindowLeftPercent(window);
  const left = percent(fill / 100);
  const elapsed = limitWindowElapsedPercent(window, nowMs);
  const evenPace = elapsed === null ? null : 100 - elapsed;
  const remaining = limitWindowRemainingMs(window, nowMs);
  return (
    <div
      className="grid items-center gap-x-4 gap-y-2 border-t border-border px-4 py-3 sm:grid-cols-[170px_minmax(0,1fr)_130px]"
      data-testid="usage-limit-window"
      data-near-cap={hot}
    >
      <div>
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className={cn("text-xl font-semibold leading-6 tabular-nums", hot && "text-[hsl(var(--destructive-text))]")}>
          {t("usage.limits.left", { percent: left })}
        </div>
      </div>
      <div
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fill)}
        aria-label={t("usage.limits.meter", { label, percent: left })}
        className="relative h-2.5 rounded-full bg-muted"
      >
        <i
          className={cn("absolute inset-y-0 left-0 rounded-full", hot && "bg-destructive", !hot && "bg-[hsl(var(--foreground)/0.8)]")}
          style={{ width: `${String(fill)}%` }}
        />
        {evenPace !== null && (
          <b
            data-testid="usage-limit-tick"
            aria-hidden="true"
            className="absolute -top-[3px] h-4 w-0.5 -translate-x-1/2 rounded-[1px] bg-foreground"
            style={{ left: `${String(evenPace)}%` }}
          />
        )}
      </div>
      <div className="text-xs sm:text-right">
        {hot && (
          <div className="inline-flex items-center gap-1 text-[hsl(var(--destructive-text))]">
            <AlertTriangle size={12} aria-hidden="true" />
            {t("usage.limits.almostUsedUp")}
          </div>
        )}
        {remaining !== null && window.resetsAt !== null && (
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="text-muted-foreground" tabIndex={0}>
                {t("usage.limits.resetsIn", { duration: formatters.duration(remaining) })}
              </div>
            </TooltipTrigger>
            <TooltipContent>{t("usage.limits.resetsAt", { time: dateTime(window.resetsAt) })}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  );
}

function UnavailableLine({ limits, onTurnOn, onCheckAgain, busy }: {
  limits: AgentProviderLimits;
  onTurnOn: (provider: AgentProviderKey) => void;
  onCheckAgain: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const name = getCodingAgent(limits.provider).displayName;
  const reason = limits.unavailable?.reason;
  let text = t("usage.limits.noWindows", { name });
  if (reason === "not_allowed") text = t("usage.limits.accessOff");
  else if (reason === "not_installed") text = t("usage.limits.notInstalled");
  else if (reason === "not_signed_in") text = t("usage.limits.notSignedIn");
  else if (limits.unavailable?.notice.code === "limits_opencode_go_unavailable") text = agentNoticeText(limits.unavailable.notice, t);
  else if (reason === "not_supported") text = t("usage.limits.notSupported", { name });
  else if (reason === "failed" && limits.unavailable !== undefined) text = agentNoticeText(limits.unavailable.notice, t);
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 text-[12.5px] text-muted-foreground">
      <span>{text}</span>
      {reason === "not_allowed" && (
        <Button size="sm" variant="outline" className="h-7" disabled={busy} onClick={() => onTurnOn(limits.provider)}>
          {t("usage.actions.turnOn")}
        </Button>
      )}
      {reason === "failed" && (
        <Button size="sm" variant="outline" className="h-7" disabled={busy} onClick={onCheckAgain}>
          {t("usage.header.checkAgain")}
        </Button>
      )}
      {reason === "not_allowed" && limits.provider === "opencode" && (
        <p className="basis-full text-right text-xs">{t("usage.firstRun.openCodeKey")}</p>
      )}
    </div>
  );
}

function ProviderLimitsBlock({ limits, nowMs, onTurnOn, onCheckAgain, busy }: {
  limits: AgentProviderLimits;
  nowMs: number;
  onTurnOn: (provider: AgentProviderKey) => void;
  onCheckAgain: () => void;
  busy: boolean;
}) {
  const windowLabel = useLimitWindowLabel();
  const hasWindows = limits.windows.length > 0;
  return (
    <section
      className="mt-3 rounded-xl border border-border bg-card"
      aria-label={getCodingAgent(limits.provider).displayName}
      data-testid={`usage-limits-${limits.provider}`}
    >
      <div className="flex flex-wrap items-center gap-2.5 px-4 py-3">
        <AgentLogo provider={limits.provider} muted={!hasWindows} />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <b className={cn("font-semibold", !hasWindows && "text-muted-foreground")}>{getCodingAgent(limits.provider).displayName}</b>
          {limits.plan !== undefined && limits.plan !== "" && <Badge variant="secondary">{limits.plan}</Badge>}
        </div>
        {!hasWindows && <UnavailableLine limits={limits} onTurnOn={onTurnOn} onCheckAgain={onCheckAgain} busy={busy} />}
      </div>
      {limits.windows.map((window) => (
        <LimitWindowRow key={window.id} window={window} label={windowLabel(window)} nowMs={nowMs} />
      ))}
    </section>
  );
}

/** Loading placeholder shaped like the Limits view. */
export function UsageLimitsSkeleton() {
  return (
    <div aria-hidden="true" data-testid="usage-skeleton" className="mt-2 animate-pulse">
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className="mt-3 h-24 rounded-xl border border-border bg-muted/40" />
      ))}
    </div>
  );
}

interface UsageLimitsViewProps {
  report: AgentLimitsReport;
  nowMs: number;
  onTurnOn: (provider: AgentProviderKey) => void;
  onCheckAgain: () => void;
  busy: boolean;
}

/** One block per coding agent with a meter per limit window, or a line saying why there is none. */
export function UsageLimitsView({ report, nowMs, onTurnOn, onCheckAgain, busy }: UsageLimitsViewProps) {
  return (
    <div className="mt-2">
      {report.providers.map((limits) => (
        <ProviderLimitsBlock
          key={limits.provider}
          limits={limits}
          nowMs={nowMs}
          onTurnOn={onTurnOn}
          onCheckAgain={onCheckAgain}
          busy={busy}
        />
      ))}
    </div>
  );
}
