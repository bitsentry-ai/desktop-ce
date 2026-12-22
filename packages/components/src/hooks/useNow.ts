import { useCallback, useState, useSyncExternalStore } from "react";

interface SharedClock { now: number; listeners: Set<() => void>; timer?: ReturnType<typeof setInterval> }
interface LocalClock { now: number }

const clocks = new Map<number, SharedClock>();

/** One interval per period, however many components read it. */
function subscribeToClock(intervalMs: number, lastSeenNow: number, notify: (now: number) => void): () => void {
  let clock = clocks.get(intervalMs);
  if (clock === undefined) {
    const created: SharedClock = { now: Date.now(), listeners: new Set() };
    created.timer = setInterval(() => {
      created.now = Date.now();
      created.listeners.forEach((listener) => { listener(); });
    }, intervalMs);
    clocks.set(intervalMs, created);
    clock = created;
  }
  const current = clock;
  const listener = () => { notify(current.now); };
  current.listeners.add(listener);
  const now = Date.now();
  if (now - lastSeenNow >= intervalMs) notify(now);
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size > 0) return;
    clearInterval(current.timer);
    if (clocks.get(intervalMs) === current) clocks.delete(intervalMs);
  };
}

/** Updates relative times at the requested interval and immediately after a deadline; never moves backwards. */
export function useNow(intervalMs: number | null = 60_000, refreshAt?: number | null): number {
  const [local] = useState<LocalClock>(() => ({ now: Date.now() }));
  const subscribe = useCallback((notify: () => void) => {
    if (intervalMs === null) return () => {};
    const advance = (now: number) => {
      if (now <= local.now) return;
      local.now = now;
      notify();
    };
    const unsubscribe = subscribeToClock(intervalMs, local.now, advance);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    if (refreshAt !== undefined && refreshAt !== null) {
      deadline = setTimeout(() => {
        advance(Math.max(Date.now(), refreshAt + 1));
      }, Math.max(1, refreshAt - Date.now()));
    }
    return () => {
      unsubscribe();
      clearTimeout(deadline);
    };
  }, [intervalMs, local, refreshAt]);
  const getSnapshot = useCallback(() => local.now, [local]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
