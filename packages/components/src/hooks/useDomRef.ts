import { useCallback, useRef } from "react";

/** Attach DOM listeners or observers to a node and dispose them when React releases it. */
export function useDomRef<T extends Element>(attach: (node: T) => undefined | (() => void)) {
  const cleanup = useRef<undefined | (() => void)>(undefined);
  return useCallback((node: T | null) => {
    cleanup.current?.();
    cleanup.current = node === null ? undefined : attach(node);
  }, [attach]);
}
