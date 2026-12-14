// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  I18nProvider,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  installI18n,
  useLocale,
  type SupportedLocale,
} from "@bitsentry-ce/i18n";
import { LanguageSwitcher } from "@bitsentry-ce/components/ui/language-switcher";

function LocaleProbe() {
  const { locale, setLocale, backendCode } = useLocale();
  return (
    <div>
      <span data-testid="active-locale">{locale}</span>
      <span data-testid="active-backend">{backendCode}</span>
      {SUPPORTED_LOCALES.map((code) => (
        <button key={code} type="button" onClick={() => { void setLocale(code); }}>
          {`switch-${code}`}
        </button>
      ))}
    </div>
  );
}

afterEach(async () => {
  cleanup();
  localStorage.clear();
  document.documentElement.lang = "";
  const state = installI18n({ locale: "en-US", detectLocale: false });
  await state.instance.changeLanguage("en-US");
  state.dispose();
});

describe("LanguageSwitcher and useLocale", () => {
  it("updates active locale across all supported locales including en-GB, en-AU, and back to en-US", async () => {
    const localeState = installI18n({ locale: "en-US", detectLocale: false });
    render(
      <I18nProvider localeState={localeState}>
        <LocaleProbe />
      </I18nProvider>,
    );

    expect(screen.getByTestId("active-locale").textContent).toBe("en-US");

    const sequence: SupportedLocale[] = ["en-GB", "en-AU", "fr-FR", "zh-CN", "id-ID", "en-US"];
    for (const next of sequence) {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: `switch-${next}` }));
      });
      await waitFor(() => {
        expect(screen.getByTestId("active-locale").textContent).toBe(next);
      });
      expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe(next);
      expect(document.documentElement.lang).toBe(next);
    }

    localeState.dispose();
  });

  it("displays the selected locale in LanguageSwitcher and allows switching back to en-US", async () => {
    if (typeof HTMLElement.prototype.scrollIntoView !== "function") {
      HTMLElement.prototype.scrollIntoView = () => undefined;
    }
    const localeState = installI18n({ locale: "en-US", detectLocale: false });
    render(
      <I18nProvider localeState={localeState}>
        <LanguageSwitcher />
        <LocaleProbe />
      </I18nProvider>,
    );

    const trigger = screen.getByRole("combobox");
    expect(trigger.textContent).toContain("English (US)");

    const cases: Array<readonly [SupportedLocale, string]> = [
      ["en-GB", "English (UK)"],
      ["en-AU", "English (Australia)"],
      ["fr-FR", "Français"],
      ["zh-CN", "简体中文"],
      ["id-ID", "Bahasa Indonesia"],
      ["en-US", "English (US)"],
    ];
    for (const [next, nativeName] of cases) {
      fireEvent.click(trigger);
      const escapedName = nativeName.replace(/[()]/g, "\\$&");
      const option = await screen.findByRole("option", { name: new RegExp(escapedName) });
      fireEvent.click(option);
      await waitFor(() => {
        expect(screen.getByTestId("active-locale").textContent).toBe(next);
      });
      expect(trigger.textContent).toContain(nativeName);
    }

    localeState.dispose();
  });
});
