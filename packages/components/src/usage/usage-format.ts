import { formatNumber, type SupportedLocale } from "@bitsentry-ce/i18n";

const MONEY_WHOLE_DOLLARS_FROM = 10_000;
const SMALLEST_SHOWN_SHARE = 0.1;
const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;
const DAY_MINUTES = 24 * HOUR_MINUTES;

/** Token counts: plain below 1,000, then compact with one decimal (9.4K, 81.7M, 24.8B in English). */
export function formatTokenCount(value: number, locale: SupportedLocale): string {
  if (Math.abs(value) < 1000) return formatNumber(Math.round(value), locale);
  return formatNumber(value, locale, { notation: "compact", maximumFractionDigits: 1 });
}

/** US dollars with thousands separators: cents below $10,000, whole dollars from there up. */
export function formatUsd(value: number, locale: SupportedLocale): string {
  const digits = Math.abs(value) >= MONEY_WHOLE_DOLLARS_FROM ? 0 : 2;
  return formatNumber(value, locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/**
 * A share from 0 to 100 with one decimal. `hasValue` says whether the thing measured is above zero, so a real but
 * tiny share reads "<0.1%" instead of a misleading "0.0%".
 */
export function formatShare(share: number, hasValue: boolean, locale: SupportedLocale): string {
  const options = { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 } as const;
  if (hasValue && share < SMALLEST_SHOWN_SHARE) {
    return `<${formatNumber(SMALLEST_SHOWN_SHARE / 100, locale, options)}`;
  }
  return formatNumber(share / 100, locale, options);
}

/** Unit words for `formatDuration`, each given the number already formatted. */
export interface DurationUnits {
  days: (value: string) => string;
  hours: (value: string) => string;
  minutes: (value: string) => string;
}

/** A remaining time in its two largest units: "1d 16h", "4h 10m", "12m". Anything above zero shows at least "1m". */
export function formatDuration(ms: number, units: DurationUnits, locale: SupportedLocale): string {
  const totalMinutes = ms <= 0 ? 0 : Math.max(1, Math.floor(ms / MINUTE_MS));
  const days = Math.floor(totalMinutes / DAY_MINUTES);
  const hours = Math.floor((totalMinutes % DAY_MINUTES) / HOUR_MINUTES);
  const minutes = totalMinutes % HOUR_MINUTES;
  const n = (value: number) => formatNumber(value, locale);
  if (days > 0) return `${units.days(n(days))} ${units.hours(n(hours))}`;
  if (hours > 0) return `${units.hours(n(hours))} ${units.minutes(n(minutes))}`;
  return units.minutes(n(minutes));
}
