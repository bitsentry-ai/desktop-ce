import { useNow } from "../hooks/useNow";
import type { ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";

import { findLastAgentMessageIndex } from "./runtimeProjection";
import { isTurnStalled } from "./turnTimelineRows";
import type { ChatMessage } from "./types";

/** How often a running reply is checked for a stall; the threshold is half an hour, so a minute is plenty. */
const STALL_CHECK_INTERVAL_MS = 60_000;

/**
 * The incident header's status. When the latest reply stopped making progress, a warning icon named "Latest reply stalled" leads the
 * incident's own status (`children`): the incident's lifecycle and the reply's state are separate facts, so both show,
 * and the one that needs attention comes first.
 * The conversation's stalled row carries the detail and Stop. Only this badge re-renders on its minute clock, and only
 * while the latest reply is running.
 */
export function ResponseStalledBadge({ messages, children }: { messages: readonly ChatMessage[]; children?: ReactNode }) {
  const { t } = useTranslation();
  const latest = messages[findLastAgentMessageIndex(messages)];
  const running = latest?.kind === "agent" && (latest.status === "thinking" || latest.status === "streaming");
  const nowMs = useNow(running ? STALL_CHECK_INTERVAL_MS : null);

  if (latest?.kind !== "agent" || !isTurnStalled(latest, nowMs)) return <>{children}</>;
  const label = t("common.incidentDetail.responseStalled");
  return (
    <span className="flex items-center gap-2">
      <span title={label} className="flex size-6 shrink-0 items-center justify-center text-[hsl(var(--warning-text))]">
        <TriangleAlert aria-hidden="true" className="size-4" />
        <span className="sr-only">{label}</span>
      </span>
      {children}
    </span>
  );
}
