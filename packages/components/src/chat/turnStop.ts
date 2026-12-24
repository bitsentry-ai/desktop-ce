import { createContext } from "react";
import { create } from "zustand";

/**
 * Stops the thread's running turn, when the host can. A turn that looks stalled offers it next to its label. Only that
 * row reads it, so a host passing a new function does not re-render the message list.
 */
export const TurnStopContext = createContext<(() => void) | null>(null);

/** Threads whose stop is not finished yet. Kept outside the page, so a thread that is opened again still shows it. */
const useStoppingThreads = create<Partial<Record<string, boolean>>>(() => ({}));

export function useIsStopping(threadId: string | null): boolean {
  return useStoppingThreads((state) => threadId !== null && state[threadId] === true);
}

/** Runs a thread's stop, once at a time. The thread counts as stopping until the stop finishes or fails. */
export async function stopThread(threadId: string, stop: () => Promise<void>): Promise<void> {
  if (useStoppingThreads.getState()[threadId] === true) return;
  useStoppingThreads.setState({ [threadId]: true });
  try {
    await stop();
  } finally {
    useStoppingThreads.setState({ [threadId]: false });
  }
}
