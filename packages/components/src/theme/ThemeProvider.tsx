import React, { useMemo, useSyncExternalStore } from "react";
import { themeSchema, type Theme, type ThemeProviderProps } from "./theme.types";
import { ThemeContext } from "./ThemeContext";

const listeners = new Set<() => void>();
let theme = readTheme();

function readTheme(): Theme {
  if (typeof window === "undefined") return "light";
  return themeSchema.safeParse(window.localStorage.getItem("theme")).data ?? themeSchema.enum.light;
}

function applyTheme(next: Theme) {
  document.documentElement.classList.toggle("dark", next === "dark");
}

function publish(next: Theme) {
  theme = next;
  applyTheme(next);
  listeners.forEach((notify) => { notify(); });
}

function storageChanged(event: StorageEvent) {
  if (event.key !== "theme") return;
  publish(readTheme());
}

function subscribeTheme(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    applyTheme(theme);
    window.addEventListener("storage", storageChanged);
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) window.removeEventListener("storage", storageChanged);
  };
}

export function toggleTheme() {
  publish(theme === "light" ? "dark" : "light");
  window.localStorage.setItem("theme", theme);
}

export const ThemeProvider: React.FC<ThemeProviderProps> = ({ children }) => {
  const current = useSyncExternalStore(subscribeTheme, () => theme, () => theme);
  const value = useMemo(() => ({ theme: current, toggleTheme }), [current]);
  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
};
