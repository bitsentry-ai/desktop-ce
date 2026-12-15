import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { z } from "zod";
import { cn } from "../lib/utils";
import { useOverlayDrawerFocus } from "./use-overlay-drawer-focus";

const overlayDrawerSizeSchema = z.enum(["md", "lg"]);

type OverlayDrawerSize = z.infer<typeof overlayDrawerSizeSchema>;

const SIZE_CLASS: Record<OverlayDrawerSize, string> = {
  md: "md:w-[min(30rem,calc(100%-3rem))]",
  lg: "md:w-[min(44rem,calc(100%-3rem))]",
};

type AsideProps = Omit<
  ComponentPropsWithoutRef<"aside">,
  | "aria-label"
  | "aria-hidden"
  | "inert"
  | "tabIndex"
  | "onKeyDown"
  | "className"
  | "children"
>;

/**
 * A panel that slides in from the right over the page it belongs to, above a dimmed backdrop, so the page keeps its
 * width. Render it inside the page's content area, whose element is `relative overflow-hidden`, so it never covers the
 * app's navigation or the window title bar, and make the page behind it `inert` while it is open.
 *
 * It closes on Escape, wherever focus is, and on a click on the backdrop. Opening moves focus into the panel and
 * closing returns it to what had it on the page before, unless another panel took it. A closed panel stays mounted, `inert` and hidden from assistive tech, so a half-filled form in
 * it survives. The caller gives the accessible label and renders its own heading and close button as `children`.
 */
export function OverlayDrawer({
  open,
  onClose,
  label,
  size = overlayDrawerSizeSchema.enum.lg,
  children,
  ...asideProps
}: AsideProps & {
  open: boolean;
  onClose: () => void;
  label: string;
  size?: OverlayDrawerSize;
  children: ReactNode;
}) {
  const focusDrawer = useOverlayDrawerFocus(open, onClose);

  return (
    <>
      <div
        aria-hidden="true"
        data-testid="overlay-drawer-backdrop"
        onClick={onClose}
        className={cn(
          "absolute inset-0 z-20 bg-black/40 transition-opacity duration-300 motion-reduce:transition-none",
          !open && "pointer-events-none opacity-0",
        )}
      />
      <aside
        {...asideProps}
        data-overlay-drawer=""
        ref={focusDrawer}
        tabIndex={-1}
        aria-label={label}
        aria-hidden={!open}
        inert={!open}
        className={cn(
          "absolute inset-y-0 right-0 z-30 flex w-full flex-col border-l border-border bg-background outline-none transition-transform duration-300 ease-out motion-reduce:transition-none",
          SIZE_CLASS[size],
          open && "translate-x-0 shadow-2xl",
          !open && "translate-x-full",
        )}
      >
        {children}
      </aside>
    </>
  );
}
