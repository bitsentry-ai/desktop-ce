import { useSyncExternalStore, type ReactNode } from "react";
import { I18nextProvider } from "react-i18next";

import type { installI18n } from "./installI18n";

export interface I18nProviderProps {
  children: ReactNode;
  fallback?: ReactNode;
  localeState?: ReturnType<typeof installI18n>;
}

export function I18nProvider({ children, fallback, localeState }: I18nProviderProps) {
  if (localeState === undefined) throw new Error("installI18n() must run at app startup before I18nProvider renders");
  const ready = useSyncExternalStore(localeState.subscribe, localeState.getSnapshot, localeState.getSnapshot);
  if (!ready) return fallback ?? null;
  return <I18nextProvider i18n={localeState.instance}>{children}</I18nextProvider>;
}
