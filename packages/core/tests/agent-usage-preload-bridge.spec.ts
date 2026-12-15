import { describe, expect, it } from "vitest";
import { createAgentUsagePreloadBridge } from "../src/features/agent-usage/create-agent-usage-preload-bridge";
import { AGENT_USAGE_IPC_CHANNELS } from "../src/features/agent-usage/agent-usage-ipc-channels";
import type { AgentSignInState } from "../src/features/agent-usage/agent-usage-schemas";
import type { DesktopPreloadBridgePort } from "../src/features/desktop/desktop-preload-bridge";

type Listener = Parameters<DesktopPreloadBridgePort["on"]>[1];

function fakeBridge() {
  const listeners = new Map<string, Set<Listener>>();
  const bridge: DesktopPreloadBridgePort = {
    platform: "darwin",
    versions: { electron: "0", chrome: "0", node: "0" },
    invoke: () => Promise.reject(new Error("not used")),
    on: (channel, listener) => {
      const set = listeners.get(channel) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(channel, set);
    },
    removeListener: (channel, listener) => {
      listeners.get(channel)?.delete(listener);
    },
    send: () => {},
    exposeInMainWorld: () => {},
  };
  const emit = (payload: unknown): void => {
    for (const listener of listeners.get(AGENT_USAGE_IPC_CHANNELS.signInStateEvent) ?? []) listener({}, payload);
  };
  return { bridge, listeners, emit };
}

describe("createAgentUsagePreloadBridge sign-in events", () => {
  it("forwards each sign-in event for the renderer to check, and stops once unsubscribed", () => {
    const { bridge, listeners, emit } = fakeBridge();
    const received: unknown[] = [];
    const unsubscribe = createAgentUsagePreloadBridge(bridge).agentAccounts.onSignInState((state) => received.push(state));
    const valid: AgentSignInState = { provider: "codex", flowId: "flow-1", phase: "waiting", url: "https://chatgpt.com/auth" };

    emit(valid);
    emit("not a state");
    unsubscribe();
    emit(valid);

    expect(received).toEqual([valid, "not a state"]);
    expect(listeners.get(AGENT_USAGE_IPC_CHANNELS.signInStateEvent)?.size).toBe(0);
  });
});
