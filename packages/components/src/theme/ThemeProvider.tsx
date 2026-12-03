import React, { useSyncExternalStore } from "react";
import { themeSchema, type Theme, type ThemeProviderProps } from "./theme.types";
import { ThemeContext } from "./ThemeContext";

const listeners = new Set<() => void>();

function readTheme(): Theme {
  if (typeof window === "undefined") return "light";
  return themeSchema.safeParse(window.localStorage.getItem("theme")).data ?? themeSchema.enum.light;
}

function applyTheme(theme: Theme) {
  localStorage.setItem("theme", theme);
  document.documentElement.classList.toggle("dark", theme === "dark");
}

export function installTheme() {
  applyTheme(readTheme());
}

export function toggleTheme() {
  applyTheme(readTheme() === "light" ? "dark" : "light");
  listeners.forEach((notify) => notify());
}

function subscribeTheme(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export const ThemeProvider: React.FC<ThemeProviderProps> = ({ children }) => {
  const theme = useSyncExternalStore(subscribeTheme, readTheme, readTheme);
  return (
    <ThemeContext.Provider value={{ theme, toggleTheme }}>
      {children}
    </ThemeContext.Provider>
  );
};
