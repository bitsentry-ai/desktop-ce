// @vitest-environment jsdom

import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverlayDrawer } from "@bitsentry-ce/components/ui/overlay-drawer";

afterEach(cleanup);

function Page({ startOpen = false, size }: { startOpen?: boolean; size?: "md" | "lg" }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <div className="relative overflow-hidden">
      <div inert={open}>
        <button type="button" onClick={() => { setOpen(true); }}>Open panel</button>
      </div>
      <OverlayDrawer open={open} onClose={() => { setOpen(false); }} label="Details" size={size}>
        <label>Note<input /></label>
        <button type="button" onClick={() => { setOpen(false); }}>Close</button>
      </OverlayDrawer>
    </div>
  );
}

type DrawerName = "Rail" | "Artifacts";

function TwoDrawers({ order }: { order: DrawerName[] }) {
  const [open, setOpen] = useState<DrawerName | null>(null);
  const other = (name: DrawerName): DrawerName => (name === "Rail" ? "Artifacts" : "Rail");
  return (
    <div className="relative overflow-hidden">
      <div inert={open !== null}>
        <button type="button" onClick={() => { setOpen("Rail"); }}>Open rail</button>
      </div>
      {order.map((name) => (
        <OverlayDrawer key={name} open={open === name} onClose={() => { setOpen(null); }} label={name}>
          <button type="button" onClick={() => { setOpen(other(name)); }}>{`Switch from ${name}`}</button>
          <button type="button" onClick={() => { setOpen(null); }}>{`Remove from ${name}`}</button>
        </OverlayDrawer>
      ))}
    </div>
  );
}

const drawer = () => screen.getByLabelText("Details", { selector: "aside" });
const backdrop = () => screen.getByTestId("overlay-drawer-backdrop");

describe("OverlayDrawer", () => {
  it("stays mounted while closed, hidden from assistive tech and inert, and keeps what was typed in it", () => {
    render(<Page startOpen />);
    fireEvent.change(screen.getByLabelText("Note"), { target: { value: "half written" } });

    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(drawer().getAttribute("aria-hidden")).toBe("true");
    expect(drawer().hasAttribute("inert")).toBe(true);
    expect(drawer().className).toContain("translate-x-full");
    expect(screen.queryByRole("complementary", { name: "Details" })).toBeNull();
    expect((screen.getByLabelText("Note") as HTMLInputElement).value).toBe("half written");
  });

  it("slides over the page with a dimmed backdrop while open", () => {
    render(<Page startOpen />);

    expect(screen.getByRole("complementary", { name: "Details" })).toBe(drawer());
    expect(drawer().getAttribute("aria-hidden")).toBe("false");
    expect(drawer().className).toContain("translate-x-0");
    expect(drawer().className).toContain("shadow-2xl");
    expect(backdrop().className).toContain("bg-black/40");
    expect(backdrop().className).not.toContain("pointer-events-none");
    expect(backdrop().getAttribute("aria-hidden")).toBe("true");
  });

  it("closes on Escape", () => {
    render(<Page startOpen />);

    fireEvent.keyDown(screen.getByLabelText("Note"), { key: "Escape" });

    expect(drawer().getAttribute("aria-hidden")).toBe("true");
  });

  it("closes on a click on the backdrop, which lets clicks through once closed", () => {
    render(<Page startOpen />);

    fireEvent.click(backdrop());

    expect(drawer().getAttribute("aria-hidden")).toBe("true");
    expect(backdrop().className).toContain("pointer-events-none");
  });

  it("moves focus into the panel when it opens and back to the opener when it closes", () => {
    render(<Page />);
    const opener = screen.getByRole("button", { name: "Open panel" });
    opener.focus();

    fireEvent.click(opener);
    expect(document.activeElement).toBe(drawer());

    fireEvent.keyDown(drawer(), { key: "Escape" });
    expect(document.activeElement).toBe(opener);
  });

  it("closes on Escape after focus has left the panel", () => {
    render(<Page startOpen />);
    expect(document.activeElement).toBe(drawer());

    drawer().blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(drawer().getAttribute("aria-hidden")).toBe("true");
  });

  it("does not close a closed panel on Escape or take the key from the page", () => {
    const onClose = vi.fn();
    render(
      <OverlayDrawer open={false} onClose={onClose} label="Details">
        <p>Body</p>
      </OverlayDrawer>,
    );

    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    [["Rail", "Artifacts"] satisfies DrawerName[]],
    [["Artifacts", "Rail"] satisfies DrawerName[]],
  ])("hands focus from one panel to the other and back to the page opener (%j)", (order) => {
    render(<TwoDrawers order={order} />);
    const opener = screen.getByRole("button", { name: "Open rail" });
    opener.focus();
    fireEvent.click(opener);
    const rail = screen.getByLabelText("Rail", { selector: "aside" });
    const artifacts = screen.getByLabelText("Artifacts", { selector: "aside" });
    expect(document.activeElement).toBe(rail);

    const switchButton = screen.getByRole("button", { name: "Switch from Rail" });
    switchButton.focus();
    fireEvent.click(switchButton);
    expect(document.activeElement).toBe(artifacts);

    fireEvent.keyDown(artifacts, { key: "Escape" });
    expect(document.activeElement).toBe(opener);
  });

  it("is wide for artifacts by default and narrower in the medium size", () => {
    const view = render(<Page />);
    expect(drawer().className).toContain("md:w-[min(44rem,calc(100%-3rem))]");

    view.unmount();
    render(<Page size="md" />);
    expect(drawer().className).toContain("md:w-[min(30rem,calc(100%-3rem))]");
  });
});
