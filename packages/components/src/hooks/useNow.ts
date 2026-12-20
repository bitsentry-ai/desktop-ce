import { useCallback, useState, useSyncExternalStore } from "react";

interface SharedClock { now: number; listeners: Set<() => void>; timer?: ReturnType<typeof setInterval> }
interface LocalClock { mountedAt: number; deadlineAt: number }

const clocks = new Map<number, SharedClock>();

/** One interval per period, however many components read it. */
function subscribeToClock(intervalMs: number, notify: () => void): () => void {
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
  current.listeners.add(notify);
  return () => {
    current.listeners.delete(notify);
    if (current.listeners.size > 0) return;
    clearInterval(current.timer);
    clocks.delete(intervalMs);
  };
}

/** Updates relative times at the requested interval and immediately after a deadline. */
export function useNow(intervalMs: number | null = 60_000, refreshAt?: number | null): number {
  const [local] = useState<LocalClock>(() => ({ mountedAt: Date.now(), deadlineAt: 0 }));
  const subscribe = useCallback((notify: () => void) => {
    if (intervalMs === null) return () => {};
    const unsubscribe = subscribeToClock(intervalMs, notify);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    if (refreshAt !== undefined && refreshAt !== null) {
      deadline = setTimeout(() => {
        local.deadlineAt = Math.max(Date.now(), refreshAt + 1);
        notify();
      }, Math.max(1, refreshAt - Date.now()));
    }
    return () => {
      unsubscribe();
      clearTimeout(deadline);
    };
  }, [intervalMs, local, refreshAt]);
  const getSnapshot = useCallback(() => {
    const shared = intervalMs === null ? 0 : clocks.get(intervalMs)?.now ?? 0;
    return Math.max(local.mountedAt, local.deadlineAt, shared);
  }, [intervalMs, local]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
