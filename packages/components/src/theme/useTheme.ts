import { useContext } from "react";
import { ThemeContext } from "./ThemeContext";

export function useTheme() {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return context;
}

/** The theme context, or undefined outside a ThemeProvider (for optional features such as a theme shortcut). */
export function useOptionalTheme() { return useContext(ThemeContext); }
