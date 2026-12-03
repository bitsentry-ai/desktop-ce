import { useCallback, useRef, type RefObject } from "react";

/** Attach to a panel to handle mouse presses outside it while it is open. */
export function useOutsideMouseDownRef<T extends HTMLElement>(onOutside: (() => void) | null, elementRef?: RefObject<T | null>) {
  const cleanup = useRef<(() => void) | null>(null);
  return useCallback((element: T | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (elementRef !== undefined) elementRef.current = element;
    if (element === null || onOutside === null) return;
    const owner = element.ownerDocument;
    const handle = (event: MouseEvent) => {
      if (event.target instanceof Node && !element.contains(event.target)) onOutside();
    };
    owner.addEventListener("mousedown", handle);
    cleanup.current = () => { owner.removeEventListener("mousedown", handle); };
  }, [elementRef, onOutside]);
}
