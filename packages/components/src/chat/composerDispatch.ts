/**
 * How the composer sends while the agent runs. Adapted from T3 Code
 * (https://github.com/pingdotgg/t3code, MIT): Enter queues, Ctrl/⌘ sends the
 * other way, and a turn that cannot take a steer always queues.
 */

import { useSyncExternalStore } from "react";
import type { AgentMessageDelivery } from "../services/contracts";

export type ComposerDispatchMode = "auto" | AgentMessageDelivery;

/** The follow-up behavior while a turn runs. T3 Code's default, and ours. */
const ACTIVE_TURN_DEFAULT: AgentMessageDelivery = "queue";

export function resolveComposerDispatchMode(input: {
  running: boolean;
  alternateModifier: boolean;
  canSteer: boolean;
}): ComposerDispatchMode {
  if (!input.running) return "auto";
  if (!input.canSteer) return "queue";
  if (input.alternateModifier) return ACTIVE_TURN_DEFAULT === "queue" ? "steer" : "queue";
  return ACTIVE_TURN_DEFAULT;
}

const released = { metaKey: false, ctrlKey: false };
let modifiers = released;
const listeners = new Set<() => void>();

const update = ({ metaKey, ctrlKey }: typeof released) => {
  if (modifiers.metaKey === metaKey && modifiers.ctrlKey === ctrlKey) return;
  modifiers = { metaKey, ctrlKey };
  listeners.forEach((notify) => notify());
};

const reset = () => { update(released); };

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", reset);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    window.removeEventListener("keydown", update);
    window.removeEventListener("keyup", update);
    window.removeEventListener("blur", reset);
    reset();
  };
}

/** Whether Ctrl or ⌘ is held, so the send button can show what a click would do. */
export function useShortcutModifierState() {
  return useSyncExternalStore(subscribe, () => modifiers, () => released);
}
