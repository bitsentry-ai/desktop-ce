import { useSyncExternalStore } from "react";
import { getDesktopApi, type DesktopSavedLlmProviderConfig } from "../services/desktop-api";
import { captureIncidentException } from "../investigation/incidents/incidentDesktopApi";

export type DesktopProviderConfigMap = Record<string, DesktopSavedLlmProviderConfig>;

interface ProviderSnapshot {
  providers: DesktopProviderConfigMap;
  loaded: boolean;
  error: unknown;
}

let snapshot: ProviderSnapshot = { providers: {}, loaded: false, error: null };
let request: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: ProviderSnapshot): void {
  snapshot = next;
  listeners.forEach((notify) => { notify(); });
}

function load(): Promise<void> {
  if (request !== null) return request;
  const llm = getDesktopApi()?.llm;
  if (llm === undefined) {
    publish({ providers: {}, loaded: true, error: null });
    return Promise.resolve();
  }
  request = llm.getProviders().then(
    (providers) => { publish({ providers, loaded: true, error: null }); },
    (error: unknown) => {
      console.error("Failed to load LLM providers:", error);
      captureIncidentException(error, { operation: "getProviders", source: "provider-config-store" });
      publish({ providers: snapshot.providers, loaded: true, error });
    },
  ).finally(() => { request = null; });
  return request;
}

const refresh = () => { void load(); };

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  if (listeners.size === 1) {
    window.addEventListener("bitsentry:llm-providers-updated", refresh);
    window.addEventListener("focus", refresh);
    refresh();
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size > 0) return;
    window.removeEventListener("bitsentry:llm-providers-updated", refresh);
    window.removeEventListener("focus", refresh);
  };
}

function getSnapshot(): ProviderSnapshot {
  return snapshot;
}

export function useDesktopProviderConfigs(): ProviderSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
