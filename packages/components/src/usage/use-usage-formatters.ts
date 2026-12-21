import { useMemo } from "react";
import { useLocale, useTranslation } from "@bitsentry-ce/i18n";
import { formatDuration, formatShare, formatTokenCount, formatUsd } from "./usage-format";

/** The Usage page's number, money, share and duration formatters, bound to the user's language. */
export interface UsageFormatters {
  tokens: (value: number) => string;
  usd: (value: number) => string;
  share: (share: number, hasValue: boolean) => string;
  duration: (ms: number) => string;
  bucketDay: (start: number, timeZone: string) => string;
  bucketHour: (start: number, timeZone: string) => string;
}

/** Locale-bound formatters for the Usage page. */
export function useUsageFormatters(): UsageFormatters {
  const { locale } = useLocale();
  const { t } = useTranslation();
  return useMemo<UsageFormatters>(() => {
    const units = {
      days: (value: string) => t("usage.duration.days", { value }),
      hours: (value: string) => t("usage.duration.hours", { value }),
      minutes: (value: string) => t("usage.duration.minutes", { value }),
    };
    const dayFormats = new Map<string, Intl.DateTimeFormat>();
    const hourFormats = new Map<string, Intl.DateTimeFormat>();
    const cached = (
      cache: Map<string, Intl.DateTimeFormat>,
      timeZone: string,
      options: Intl.DateTimeFormatOptions,
    ): Intl.DateTimeFormat => {
      let format = cache.get(timeZone);
      if (format === undefined) {
        format = new Intl.DateTimeFormat(locale, { ...options, timeZone });
        cache.set(timeZone, format);
      }
      return format;
    };
    return {
      tokens: (value) => formatTokenCount(value, locale),
      usd: (value) => formatUsd(value, locale),
      share: (share, hasValue) => formatShare(share, hasValue, locale),
      duration: (ms) => formatDuration(ms, units, locale),
      bucketDay: (start, timeZone) =>
        cached(dayFormats, timeZone, { day: "numeric", month: "short" }).format(start),
      bucketHour: (start, timeZone) =>
        cached(hourFormats, timeZone, { hour: "numeric", minute: "2-digit" }).format(start),
    };
  }, [locale, t]);
}

