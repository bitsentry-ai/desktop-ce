import { useCallback, useState, useSyncExternalStore } from "react";

interface ClockListener {
  interval: number;
  nextTick: number;
  deadline: number;
  notify: (time: number) => void;
}

const listeners = new Set<ClockListener>();
let timer: ReturnType<typeof setTimeout> | undefined;

function scheduleTick() {
  clearTimeout(timer);
  if (listeners.size === 0) return;

  let earliest = Infinity;
  for (const listener of listeners) {
    earliest = Math.min(earliest, listener.nextTick, listener.deadline);
  }
  timer = setTimeout(
    tick,
    Math.min(2_147_483_647, Math.max(1, earliest - Date.now())),
  );
}

function tick() {
  const now = Date.now();
  for (const listener of listeners) {
    if (listener.nextTick > now && listener.deadline > now) continue;

    let snapshot = now;
    if (listener.deadline <= now) {
      snapshot = Math.max(now, listener.deadline + 1);
      listener.deadline = Infinity;
    }
    if (listener.nextTick <= now) listener.nextTick = now + listener.interval;
    listener.notify(snapshot);
  }
  scheduleTick();
}

/** Updates relative times at the requested interval and immediately after a deadline. */
export function useNow(intervalMs: number | null = 60_000, refreshAt?: number | null): number {
  const [clock] = useState(() => {
    let snapshot = Date.now();
    return {
      getSnapshot: () => snapshot,
      update: (now: number) => {
        snapshot = now;
      },
    };
  });
  const subscribe = useCallback(
    (notify: () => void) => {
      if (intervalMs === null) return () => {};
      const listener: ClockListener = {
        interval: intervalMs,
        nextTick: Date.now() + intervalMs,
        deadline: refreshAt ?? Infinity,
        notify: (now) => {
          clock.update(now);
          notify();
        },
      };
      listeners.add(listener);
      scheduleTick();
      return () => {
        listeners.delete(listener);
        scheduleTick();
      };
    },
    [clock, intervalMs, refreshAt],
  );
  return useSyncExternalStore(subscribe, clock.getSnapshot, clock.getSnapshot);
}
