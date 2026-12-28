import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  resolveSupportedLocale,
  type SupportedLocale,
} from "./config";
import {
  ensureLocaleResources,
  getSharedI18nInstance,
  hasLocaleResources,
} from "./instance";

interface LocaleOptions {
  locale?: SupportedLocale;
  detectLocale?: boolean;
  loadResources?: (locale: SupportedLocale) => Promise<void>;
}

export function resolveInitialLocale(
  locale: SupportedLocale | undefined,
  detectLocale: boolean,
): SupportedLocale {
  if (locale !== undefined) {
    return locale;
  }

  const storedLocale = readStoredLocale();
  if (storedLocale !== null) {
    return storedLocale;
  }

  if (detectLocale) {
    const navigatorLocale = readNavigatorLocale();
    if (navigatorLocale !== null) {
      return navigatorLocale;
    }
  }

  return DEFAULT_LOCALE;
}

function readStoredLocale(): SupportedLocale | null {
  if (typeof window === "undefined") return null;
  try {
    return resolveSupportedLocale(
      window.localStorage.getItem(LOCALE_STORAGE_KEY),
    );
  } catch {
    return null;
  }
}

function readNavigatorLocale(): SupportedLocale | null {
  if (typeof navigator === "undefined") return null;
  return resolveSupportedLocale(navigator.language);
}

/** Start loading the app locale before mounting the provider. */
export function installI18n({ locale, detectLocale = true, loadResources }: LocaleOptions = {}) {
  const initialLocale = resolveInitialLocale(locale, detectLocale);
  const instance = getSharedI18nInstance({ locale: initialLocale, detectLocale });
  const listeners = new Set<() => void>();
  let ready = hasLocaleResources(initialLocale);
  let active = true;

  function persistLocale() {
    if (locale === undefined || typeof window === "undefined") return;
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      return undefined;
    }
  }

  async function load() {
    let language = initialLocale;
    try {
      await (loadResources?.(language) ?? ensureLocaleResources(language, instance));
    } catch {
      language = DEFAULT_LOCALE;
    }
    if (!active) return;
    if (instance.language !== language) await instance.changeLanguage(language);
    if (!active) return;
    if (typeof document !== "undefined") document.documentElement.lang = language;
    if (locale === language) persistLocale();
    ready = true;
    listeners.forEach((notify) => { notify(); });
  }
  const loaded = load();
  return {
    instance,
    loaded,
    getSnapshot: () => ready,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    dispose: () => { active = false; },
  };
}
