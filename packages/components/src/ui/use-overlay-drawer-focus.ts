import { useCallback, useRef, useSyncExternalStore } from "react";

const OVERLAY_DRAWER_SELECTOR = "[data-overlay-drawer]";

function isInsideDrawerOrInert(element: Element): boolean {
  return element.closest(OVERLAY_DRAWER_SELECTOR) !== null || element.closest("[inert]") !== null;
}

function focusIsInOpenDrawer(): boolean {
  const active = document.activeElement;
  if (active === null) return false;
  const drawer = active.closest(OVERLAY_DRAWER_SELECTOR);
  return drawer !== null && !drawer.hasAttribute("inert");
}

function noSnapshot(): number {
  return 0;
}

/**
 * Focus and Escape for a drawer that covers the page it belongs to. Opening it moves focus into the drawer, whether the
 * engineer opened it or it opened by itself, and Escape anywhere on the page closes it while it is open, even after
 * focus left it. Closing it puts focus back on what had it on the page before, unless another drawer took focus in
 * the meantime. Focus inside any drawer, or on an inert element, is never remembered as the place to go back to. Pass
 * the returned callback as the `ref` of the drawer element, which needs a `tabIndex` and a `data-overlay-drawer`
 * attribute.
 */
export function useOverlayDrawerFocus(open: boolean, onClose: () => void) {
  const focusOutside = useRef<HTMLElement | null>(null);
  const returning = useRef(false);

  const subscribeToEscape = useCallback(
    () => {
      if (!open) return () => undefined;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        onClose();
      };
      document.addEventListener("keydown", onKeyDown);
      return () => {
        document.removeEventListener("keydown", onKeyDown);
      };
    },
    [open, onClose],
  );
  useSyncExternalStore(subscribeToEscape, noSnapshot, noSnapshot);

  return useCallback(
    (drawer: HTMLElement | null) => {
      if (drawer === null) return undefined;
      if (open) {
        drawer.focus({ preventScroll: true });
        return () => {
          returning.current = true;
        };
      }
      const remember = (target: EventTarget | null) => {
        if (!(target instanceof HTMLElement) || target === document.body)
          return;
        if (isInsideDrawerOrInert(target)) return;
        focusOutside.current = target;
      };
      const onFocusIn = (event: FocusEvent) => {
        remember(event.target);
      };
      if (returning.current) {
        returning.current = false;
        const target = focusOutside.current;
        if (
          target?.isConnected === true &&
          target.closest("[inert]") === null &&
          !focusIsInOpenDrawer()
        ) {
          target.focus({ preventScroll: true });
        }
      }
      remember(document.activeElement);
      document.addEventListener("focusin", onFocusIn);
      return () => {
        document.removeEventListener("focusin", onFocusIn);
      };
    },
    [open],
  );
}
