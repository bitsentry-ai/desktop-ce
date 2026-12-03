import { useCallback, useState, useSyncExternalStore } from "react";

/** Updates relative times at the requested interval and immediately after a deadline. */
export function useNow(intervalMs: number | null = 60_000, refreshAt?: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  const subscribe = useCallback((notify: () => void) => {
    if (intervalMs === null) return () => {};
    const interval = setInterval(() => {
      setNow(Date.now());
      notify();
    }, intervalMs);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    if (refreshAt !== undefined && refreshAt !== null) {
      deadline = setTimeout(() => {
        setNow(Math.max(Date.now(), refreshAt + 1));
        notify();
      }, Math.max(1, refreshAt - Date.now()));
    }
    return () => {
      clearInterval(interval);
      clearTimeout(deadline);
    };
  }, [intervalMs, refreshAt]);
  return useSyncExternalStore(subscribe, () => now, () => now);
}
