import type { JsonObject } from "../json.types";
import { getSharedI18nInstance } from "@bitsentry-ce/i18n";

type Translate = (key: string, options?: JsonObject) => string;

/** How long ago a timestamp was, as short as a list column needs it: "just now", "12m ago", "3h ago", "45d ago". */
export function shortRelativeTime(
  iso: string,
  t: Translate = getSharedI18nInstance().t,
  nowMs: number = Date.now(),
): string {
  const diff = nowMs - new Date(iso).getTime();
  if (Number.isNaN(diff)) return "";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return t("common.relativeTime.justNow");
  if (minutes < 60) return t("common.relativeTime.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("common.relativeTime.hoursAgo", { count: hours });
  return t("common.relativeTime.daysAgo", { count: Math.floor(hours / 24) });
}
