import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let snapshot = typeof navigator === "undefined" ? true : navigator.onLine;

function update() {
  const next = navigator.onLine;
  if (snapshot === next) return;
  snapshot = next;
  listeners.forEach((notify) => { notify(); });
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    window.addEventListener("bitsentry:connection-status", update);
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size > 0) return;
    window.removeEventListener("online", update);
    window.removeEventListener("offline", update);
    window.removeEventListener("bitsentry:connection-status", update);
  };
}

export function useOnlineStatus(): boolean {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}
