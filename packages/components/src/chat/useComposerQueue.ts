import { useSyncExternalStore } from "react";
import type { AgentServicePort } from "../services/contracts";
import type { ComposerQueue } from "./QueuedMessagesPanel";
import type { AgentQueuedMessage, AgentThreadSnapshot, ComposerAttachment } from "./types";

/** The queue as the latest snapshot of a session reports it. */
export interface SessionQueueState {
  messages: AgentQueuedMessage[];
  held: boolean;
  canSteer: boolean;
}

export const EMPTY_SESSION_QUEUE: SessionQueueState = { messages: [], held: false, canSteer: false };

export function sessionQueueFromSnapshot(snapshot: AgentThreadSnapshot): SessionQueueState {
  return {
    messages: snapshot.queuedMessages ?? [],
    held: snapshot.queueHeld === true,
    canSteer: snapshot.canSteer === true,
  };
}

/** Whether two queue states show the same thing, so an unchanged queue keeps its identity. */
export function sameSessionQueue(left: SessionQueueState | undefined, right: SessionQueueState): boolean {
  if (left === undefined) return false;
  return left.held === right.held &&
    left.canSteer === right.canSteer &&
    left.messages.length === right.messages.length &&
    left.messages.every((message, index) => {
      const other = right.messages[index];
      return message.id === other.id && message.text === other.text && message.steer === other.steer &&
        (message.attachments ?? []).length === (other.attachments ?? []).length;
    });
}

type Draft = { prompt: string; images: ComposerAttachment[] };

/** Keep the original draft until the engineer finishes editing or the agent consumes the queued message. */
export function createComposerQueueEditor() {
  let edit: { id: string; sessionId: string; draft: Draft; restore: (draft: Draft) => void } | null = null;
  const listeners = new Set<() => void>();
  const changed = () => { listeners.forEach((notify) => notify()); };
  const finish = (consumed: boolean) => {
    const current = edit;
    if (current === null) return;
    edit = null;
    if (!consumed || current.draft.prompt.trim().length > 0 || current.draft.images.length > 0) current.restore(current.draft);
    changed();
  };
  return {
    getSnapshot: () => edit,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    start(id: string, sessionId: string, draft: Draft, restore: (draft: Draft) => void) {
      if (edit !== null && edit.sessionId !== sessionId) finish(true);
      edit = { id, sessionId, draft: edit?.draft ?? draft, restore };
      changed();
    },
    receive(sessionId: string, queue: SessionQueueState) {
      if (edit?.sessionId === sessionId && !queue.messages.some((message) => message.id === edit?.id)) finish(true);
    },
    leave() { finish(true); },
    cancel() { finish(false); },
  };
}

/**
 * Queue actions for the composer, and editing a queued message in place of
 * the draft. Like T3 Code, editing moves the message into the composer and
 * keeps the draft aside until the edit is saved or cancelled. If the message
 * runs while it is being edited, the edit becomes the draft when there was no
 * draft, and is dropped otherwise.
 */
export function useComposerQueue(input: {
  agent: Pick<AgentServicePort, "updateQueue">;
  editor: ReturnType<typeof createComposerQueueEditor>;
  sessionId: string | null;
  queue: SessionQueueState;
  isRunning: boolean;
  /** Reads the draft when an edit starts, so the caller does not re-render on every keystroke. */
  getPrompt: () => string;
  images: ComposerAttachment[];
  setPrompt: (prompt: string) => void;
  setImages: (images: ComposerAttachment[]) => void;
}){
  const { agent, editor, sessionId, queue, isRunning, getPrompt, images, setPrompt, setImages } = input;
  const edit = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot);
  const editingId = edit?.sessionId === sessionId ? edit.id : null;

  const update = async (request: Parameters<NonNullable<AgentServicePort["updateQueue"]>>[0]) => {
    if (agent.updateQueue === undefined) return false;
    try {
      await agent.updateQueue(request);
      return true;
    } catch (error) {
      // The runtime already ran or removed the message; the next snapshot shows the queue as it is.
      console.warn("Queued message update failed:", error);
      return false;
    }
  };

  const saveEdit = async (text: string, editedImages: ComposerAttachment[]) => {
    if (sessionId === null || editingId === null) return;
    const saved = await update({ sessionId, action: "edit", messageId: editingId, message: text, attachments: editedImages });
    // After a failure the edited text stays in the composer, so the engineer can send it again.
    if (saved && editor.getSnapshot() === edit) editor.cancel();
  };

  const resume = async () => {
    if (sessionId === null) return;
    await update({ sessionId, action: "resume" });
  };

  if (sessionId === null || agent.updateQueue === undefined) {
    return { composerQueue: undefined, editingId: null, saveEdit, resume };
  }

  const composerQueue: ComposerQueue = {
    messages: queue.messages,
    held: queue.held,
    canSteer: queue.canSteer,
    isRunning,
    editingId,
    onEdit: (message) => {
      editor.start(message.id, sessionId, { prompt: getPrompt(), images }, (draft) => {
        setPrompt(draft.prompt);
        setImages(draft.images);
      });
      setPrompt(message.text);
      setImages(message.attachments ?? []);
    },
    onCancelEdit: editor.cancel,
    onRemove: async (id) => { await update({ sessionId, action: "remove", messageId: id }); },
    onSteer: async (id) => { await update({ sessionId, action: "steer", messageId: id }); },
    onReorder: async (id, beforeId) => { await update({ sessionId, action: "reorder", messageId: id, beforeMessageId: beforeId }); },
  };

  return { composerQueue, editingId, saveEdit, resume };
}
