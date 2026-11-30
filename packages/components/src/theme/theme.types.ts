import { z } from "zod";

export const themeSchema = z.enum([
  "light",
  "dark",
]);
export type Theme = z.infer<typeof themeSchema>;

export interface ThemeContextType {
  theme: Theme;
  toggleTheme: () => void;
}

export interface ThemeProviderProps {
  children: React.ReactNode;
}
