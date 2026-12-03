// @vitest-environment jsdom

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installI18n, I18nProvider, useTranslation } from "@bitsentry-ce/i18n";

function Probe() {
  const { t } = useTranslation();
  return <p>{t("common.results.wrapLines")}</p>;
}

describe("real i18n in tests", () => {
  it("requires locale installation at startup", () => {
    expect(() => render(<I18nProvider><Probe /></I18nProvider>)).toThrow("installI18n() must run at app startup before I18nProvider renders");
  });

  it("resolves English text on the first render", () => {
    const localeState = installI18n({ locale: "en-US", detectLocale: false });
    render(
      <I18nProvider localeState={localeState}>
        <Probe />
      </I18nProvider>,
    );
    expect(screen.getByText("Wrap lines")).toBeTruthy();
  });
});

afterEach(cleanup);
