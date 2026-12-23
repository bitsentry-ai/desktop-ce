import "@bitsentry-ce/components/desktop/desktop-index.css";
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import { installI18n, SUPPORTED_LOCALES } from "@bitsentry-ce/i18n";
import { SidebarRow, SidebarRunStatus, SidebarSection } from "@bitsentry-ce/components/layout/SidebarRows";

const TITLE = "Create a read-only runbook to check the disk";

afterEach(cleanup);

it.each(SUPPORTED_LOCALES)("keeps the chat title readable beside the needs input label in %s", async (locale) => {
  const { instance, loaded } = installI18n({ locale });
  await loaded;
  const label = instance.t("navigation.navbar.incidentStatus.needsInput");
  render(
    <MemoryRouter>
      {/* The default sidebar: 17rem wide with 0.75rem of padding, less a 12px scrollbar. */}
      <div style={{ width: "17rem", padding: "0 calc(0.75rem + 12px) 0 0.75rem" }}>
        <SidebarSection>
          <SidebarRow to="/incidents?id=1" title={TITLE} active={false} live trailing={<SidebarRunStatus state="needs-input" label={label} />} />
        </SidebarSection>
      </div>
    </MemoryRouter>,
  );

  const row = screen.getByRole("link").getBoundingClientRect();
  const title = screen.getByText(TITLE).getBoundingClientRect();
  const status = screen.getByText(label).getBoundingClientRect();
  expect(title.width).toBeGreaterThan(row.width * 0.4);
  // The whole label still shows: it wraps instead of running over the title or out of the row.
  expect(status.left).toBeGreaterThanOrEqual(title.right);
  expect(status.right).toBeLessThanOrEqual(row.right);
});
