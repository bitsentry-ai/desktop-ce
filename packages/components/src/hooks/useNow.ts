import { useCallback, useState, useSyncExternalStore } from "react";

interface Clock { now: number }

/** Updates relative times at the requested interval and immediately after a deadline. */
export function useNow(intervalMs: number | null = 60_000, refreshAt?: number | null): number {
  const [clock] = useState<Clock>(() => ({ now: Date.now() }));
  const subscribe = useCallback((notify: () => void) => {
    if (intervalMs === null) return () => {};
    const interval = setInterval(() => {
      clock.now = Date.now();
      notify();
    }, intervalMs);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    if (refreshAt !== undefined && refreshAt !== null) {
      deadline = setTimeout(() => {
        clock.now = Math.max(Date.now(), refreshAt + 1);
        notify();
      }, Math.max(1, refreshAt - Date.now()));
    }
    return () => {
      clearInterval(interval);
      clearTimeout(deadline);
    };
  }, [clock, intervalMs, refreshAt]);
  const getSnapshot = useCallback(() => clock.now, [clock]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
