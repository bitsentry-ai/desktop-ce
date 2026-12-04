import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();

function browserOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

function update() {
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

export function useOnlineStatus(getStatus: () => boolean = browserOnline): boolean {
  return useSyncExternalStore(subscribe, getStatus, getStatus);
}
