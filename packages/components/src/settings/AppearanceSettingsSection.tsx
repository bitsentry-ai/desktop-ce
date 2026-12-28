import { type ReactNode } from "react";
import { Sun, Moon } from "lucide-react";
import { cn } from "../lib/utils";
import { useTheme } from "../theme";
import { useTranslation } from "@bitsentry-ce/i18n";
import { LanguageSwitcher } from "../ui/language-switcher";
import { SettingsRow } from "./SettingsRow";

interface AppearanceSettingsSectionProps {
  extraRows?: ReactNode;
}

export function AppearanceSettingsSection({
  extraRows,
}: AppearanceSettingsSectionProps) {
  const { t } = useTranslation();
  const { theme, toggleTheme } = useTheme();

  return (
    <div className="rounded-lg border border-border divide-y divide-border">
      <SettingsRow
        label={t("settings.appearanceSettingsSection.theme")}
        controlLayout="compact"
      >
        <ThemeSelector theme={theme} onToggle={toggleTheme} />
      </SettingsRow>

      <SettingsRow
        label={t("settings.appearanceSettingsSection.language")}
      >
        <LanguageSwitcher
          className="w-full"
          triggerClassName="h-8 w-full text-xs whitespace-nowrap"
        />
      </SettingsRow>

      {extraRows}
    </div>
  );
}

const THEME_OPTIONS = [
  { value: "light", icon: Sun, labelKey: "settings.appearanceSettingsSection.themeLight" },
  { value: "dark", icon: Moon, labelKey: "settings.appearanceSettingsSection.themeDark" },
] as const;

/**
 * Light and Dark as one segmented control: each option shows its own icon, and the current one carries the shared
 * selection tint, so the control states what is selected rather than what a click would switch to.
 */
function ThemeSelector({ theme, onToggle }: { theme: string; onToggle: () => void }) {
  const { t } = useTranslation();
  return (
    <div
      role="radiogroup"
      aria-label={t("settings.appearanceSettingsSection.theme")}
      className="inline-flex rounded-md border border-border bg-background p-0.5"
    >
      {THEME_OPTIONS.map(({ value, icon: Icon, labelKey }) => {
        const selected = theme === value;
        let selectionClass = "text-muted-foreground hover:bg-accent hover:text-foreground";
        if (selected) {
          selectionClass = cn(
            "bg-[hsl(var(--selection))] text-foreground",
            "shadow-[inset_0_0_0_1px_hsl(var(--brand-emphasis-border))]",
          );
        }
        return (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => {
              if (!selected) onToggle();
            }}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-[5px] px-3 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-sm:h-10",
              selectionClass,
            )}
          >
            <Icon size={14} aria-hidden="true" />
            {t(labelKey)}
          </button>
        );
      })}
    </div>
  );
}

export default AppearanceSettingsSection;
