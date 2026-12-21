import type { AgentNotice, AgentNoticeCode } from "@bitsentry-ce/core/features/agent-usage";

type Translate = (key: string, options?: { count?: number }) => string;

const NOTICE_KEYS = new Map<AgentNoticeCode, string>([
  ["usage_not_allowed", "usage.notice.usageNotAllowed"],
  ["limits_not_allowed", "usage.notice.usageNotAllowed"],
  ["usage_history_not_found", "usage.notice.usageHistoryNotFound"],
  ["usage_files_skipped", "usage.notice.usageFilesSkipped"],
  ["usage_records_skipped", "usage.notice.usageRecordsSkipped"],
  ["usage_read_failed", "usage.notice.usageReadFailed"],
  ["limits_not_installed", "usage.limits.notInstalled"],
  ["limits_not_signed_in", "usage.limits.notSignedIn"],
  ["limits_opencode_go_unavailable", "usage.limits.openCodeGoUnavailable"],
  ["limits_read_failed", "usage.notice.limitsReadFailed"],
]);

/** The words for a notice the main process sent as a code, with its count filled in. */
export function agentNoticeText(notice: AgentNotice, t: Translate): string {
  const key = NOTICE_KEYS.get(notice.code) ?? "usage.notice.unknown";
  return t(key, { count: notice.count ?? 0 });
}
