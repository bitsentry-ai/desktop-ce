import { useTranslation as useTranslationBase } from "react-i18next";

import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  mapLocaleToBackendCode,
  resolveSupportedLocale,
  type SupportedLocale,
} from "./config";
import { ensureLocaleResources } from "./instance";

export { useTranslationBase as useTranslation };

export interface UseLocaleResult {
  locale: SupportedLocale;
  setLocale: (next: SupportedLocale) => Promise<void>;
  supportedLocales: readonly SupportedLocale[];
  backendCode: string;
}

type I18nInstance = ReturnType<typeof useTranslationBase>["i18n"];

const localeChangers = new WeakMap<I18nInstance, UseLocaleResult["setLocale"]>();

async function changeLocale(
  next: SupportedLocale,
  i18n: I18nInstance,
): Promise<void> {
  await ensureLocaleResources(next, i18n);
  await i18n.changeLanguage(next);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      /* ignore storage errors */
    }
  }
  if (typeof document !== "undefined") {
    document.documentElement.lang = next;
  }
}

function getLocaleChanger(i18n: I18nInstance): UseLocaleResult["setLocale"] {
  const cached = localeChangers.get(i18n);
  if (cached !== undefined) return cached;
  const changer = (next: SupportedLocale) => changeLocale(next, i18n);
  localeChangers.set(i18n, changer);
  return changer;
}

export function useLocale(): UseLocaleResult {
  const { i18n } = useTranslationBase();
  const current =
    resolveSupportedLocale(i18n.language) ??
    resolveSupportedLocale(i18n.resolvedLanguage) ??
    DEFAULT_LOCALE;

  const setLocale = getLocaleChanger(i18n);

  return {
    locale: current,
    setLocale,
    supportedLocales: SUPPORTED_LOCALES,
    backendCode: mapLocaleToBackendCode(current),
  };
}

export function getCurrentLocale(): SupportedLocale {
  if (typeof window === "undefined") return DEFAULT_LOCALE;
  try {
    const stored = resolveSupportedLocale(
      window.localStorage.getItem(LOCALE_STORAGE_KEY),
    );
    if (stored !== null) return stored;
  } catch {
    /* ignore storage errors */
  }
  if (typeof navigator !== "undefined") {
    const detected = resolveSupportedLocale(navigator.language);
    if (detected !== null) return detected;
  }
  return DEFAULT_LOCALE;
}
