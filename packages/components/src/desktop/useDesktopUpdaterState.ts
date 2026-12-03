import { useSyncExternalStore } from "react";
import { getDesktopApi, type DesktopUpdaterState } from "../services/desktop-api";

interface UpdaterSnapshot {
  state: DesktopUpdaterState | null;
  error: unknown;
}

let snapshot: UpdaterSnapshot = { state: null, error: null };
const listeners = new Set<() => void>();
let stopState: (() => void) | undefined;
let eventVersion = 0;

function publish(next: UpdaterSnapshot): void {
  snapshot = next;
  listeners.forEach((notify) => { notify(); });
}

function attach(): void {
  const updater = getDesktopApi()?.updater;
  if (updater === undefined) return;
  stopState = updater.onState((state) => {
    eventVersion += 1;
    publish({ state, error: null });
  });
  const requestedVersion = eventVersion;
  void updater.getState().then(
    (state) => { if (eventVersion === requestedVersion) publish({ state, error: null }); },
    (error: unknown) => { if (eventVersion === requestedVersion) publish({ state: null, error }); },
  );
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  if (listeners.size === 1) attach();
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) {
      stopState?.();
      stopState = undefined;
    }
  };
}

function getSnapshot(): UpdaterSnapshot {
  return snapshot;
}

export function useDesktopUpdaterState(): UpdaterSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
