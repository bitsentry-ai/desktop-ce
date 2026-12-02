// @vitest-environment jsdom

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider, useTranslation } from "@bitsentry-ce/i18n";

function Probe() {
  const { t } = useTranslation();
  return <p>{t("common.results.wrapLines")}</p>;
}

describe("real i18n in tests", () => {
  it("resolves English text on the first render", () => {
    render(
      <I18nProvider locale="en-US" detectLocale={false}>
        <Probe />
      </I18nProvider>,
    );
    expect(screen.getByText("Wrap lines")).toBeTruthy();
  });
});

afterEach(cleanup);
