import { useEffect, useState } from "react";

/**
 * The current time in milliseconds, moved on every `intervalMs`. Pass it to relative-time formatters so text like
 * "5m ago" keeps advancing in memoized subtrees between data changes.
 *
 * `refreshAt` names one instant that must not be shown stale, such as a deadline the data says is coming: the clock
 * moves to the real time at that instant (immediately when it already passed), without waiting for the next tick.
 */
export function useNow(intervalMs = 60_000, refreshAt?: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => { setNow(Date.now()); }, intervalMs);
    return () => { clearInterval(id); };
  }, [intervalMs]);
  useEffect(() => {
    if (refreshAt === undefined || refreshAt === null) return;
    const id = setTimeout(
      () => { setNow(Math.max(Date.now(), refreshAt + 1)); },
      Math.max(1, refreshAt - Date.now()),
    );
    return () => { clearTimeout(id); };
  }, [refreshAt]);
  return now;
}
