import { Link, useLocation } from "react-router-dom";
import { Gauge } from "lucide-react";
import { useFormatters, useTranslation } from "@bitsentry-ce/i18n";
import type { AgentUsageApi } from "@bitsentry-ce/core/features/agent-usage";
import { cn } from "../lib/utils";
import { getCodingAgent } from "../settings/codingAgentRegistry";
import { closestLimitWindow, isLimitNearCap } from "./agent-limit-window";
import { anyUsageAccessOn, useAgentLimitsQuery, useAgentUsageAccessQuery } from "./agent-usage-queries";
import { useLimitWindowLabel } from "./use-limit-window-label";

const USAGE_PATH = "/usage";

interface SidebarUsageBarProps {
  /** `window.bitsentry.agentUsage`, or undefined when this build of the app does not have it. */
  usage: AgentUsageApi | undefined;
}

/**
 * The sidebar's link to the Usage page. When a coding agent reports a plan limit it shows a meter for the window
 * closest to its cap; otherwise it shows the word "Usage" and the page explains why.
 */
export function SidebarUsageBar({ usage }: SidebarUsageBarProps) {
  const { t } = useTranslation();
  const { percent } = useFormatters();
  const windowLabel = useLimitWindowLabel();
  const location = useLocation();
  const access = useAgentUsageAccessQuery(usage);
  const accessOn = access.data !== undefined && anyUsageAccessOn(access.data);
  const limits = useAgentLimitsQuery(usage, accessOn);
  const closest = accessOn && limits.data !== undefined ? closestLimitWindow(limits.data) : null;
  const active = location.pathname === USAGE_PATH;
  const label = t("navigation.navbar.usage");

  if (closest === null) {
    return (
      <Link to={USAGE_PATH} data-tour="nav-usage" title={label} className={cn("nav-item min-w-0 flex-1", active && "active")}>
        <Gauge size={16} aria-hidden="true" />
        <div className="bs-sidebar-label min-w-0 flex-1 truncate">{label}</div>
      </Link>
    );
  }

  const hot = isLimitNearCap(closest.window);
  const leftPercent = Math.min(100, Math.max(0, 100 - closest.window.usedPercent));
  const left = percent(Math.round(leftPercent) / 100);
  const name = t("usage.sidebar.limit", {
    name: getCodingAgent(closest.provider).displayName,
    label: windowLabel(closest.window),
    percent: left,
  });
  return (
    <Link
      to={USAGE_PATH}
      data-tour="nav-usage"
      data-near-cap={hot}
      aria-label={name}
      title={name}
      className={cn("nav-item min-w-0 flex-1", active && "active")}
    >
      <Gauge size={16} aria-hidden="true" />
      <div className="bs-sidebar-label flex min-w-0 flex-1 items-center gap-2" aria-hidden="true">
        <div className="relative h-1.5 min-w-0 flex-1 rounded-full bg-muted">
          <i
            data-testid="sidebar-usage-fill"
            className={cn("absolute inset-y-0 left-0 rounded-full", hot && "bg-destructive", !hot && "bg-primary")}
            style={{ width: `${String(leftPercent)}%` }}
          />
        </div>
        <span className="text-xs tabular-nums">{left}</span>
      </div>
    </Link>
  );
}
