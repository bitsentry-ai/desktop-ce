import { getCurrentLocale } from "@bitsentry-ce/i18n";

/** "3 hours ago" style text for a timestamp; the exact time belongs in a `title` next to it. */
export function relativeTime(iso: string, nowMs: number = Date.now()): string {
  const seconds = Math.round((new Date(iso).getTime() - nowMs) / 1000);
  if (Number.isNaN(seconds)) return "";
  const formatter = new Intl.RelativeTimeFormat(getCurrentLocale(), { numeric: "auto" });
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [["day", 86_400], ["hour", 3_600], ["minute", 60]];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return formatter.format(Math.round(seconds / size), unit);
  }
  return formatter.format(Math.round(seconds / 60), "minute");
}
