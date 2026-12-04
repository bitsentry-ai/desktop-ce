import { useCallback, useState, useSyncExternalStore } from "react";
import type { AssistantCitation } from "@bitsentry-ce/core/features/chat/citations";
import {
  captureSelectionCitation,
  isSelectionRectVisibleInViewport,
  type CitationSourceAnchor,
} from "./citationDom";
import { observeSelectionActions, resolveSelectionActionPosition, type SelectionActionPoint } from "./selectionActions";

interface CitationSelection {
  citation: AssistantCitation;
  anchor: CitationSourceAnchor;
  position: SelectionActionPoint;
  left: number;
  top: number;
}

type GetViewport = () => HTMLElement | null;

function lastRect(rects: DOMRectList): DOMRect | undefined {
  return rects.length > 0 ? Array.from(rects)[rects.length - 1] : undefined;
}

function createSelectionStore() {
  let snapshot: CitationSelection | null = null;
  let button: HTMLButtonElement | null = null;
  const listeners = new Set<() => void>();
  let actions: ReturnType<typeof observeSelectionActions> | null = null;

  const publish = (next: CitationSelection | null) => {
    snapshot = next;
    listeners.forEach((notify) => { notify(); });
  };
  const clear = () => { publish(null); };
  const clamp = () => {
    if (snapshot === null || button === null) return;
    const rect = button.getBoundingClientRect();
    const left = Math.max(8, Math.min(snapshot.position.x, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(snapshot.position.y, window.innerHeight - rect.height - 8));
    if (snapshot.left === left && snapshot.top === top) return;
    publish({ ...snapshot, left, top });
  };
  const stop = () => {
    actions?.dispose();
    actions = null;
    publish(null);
  };

  return {
    subscribe(notify: () => void, getViewport: GetViewport, threadId: string) {
      listeners.add(notify);
      if (listeners.size === 1 && actions === null) {
        const update = (pointer: SelectionActionPoint | null) => {
          const viewport = getViewport();
          if (viewport === null) {
            clear();
            return;
          }
          const captured = captureSelectionCitation(viewport, threadId);
          if (captured === null || !isSelectionRectVisibleInViewport(captured.anchor)) {
            clear();
            return;
          }
          const rects = captured.anchor.range.getClientRects();
          const pointerOnText = pointer !== null && Array.from(rects).some((line) =>
            pointer.x >= line.left - 8 && pointer.x <= line.right + 8 && pointer.y >= line.top - 8 && pointer.y <= line.bottom + 8);
          const position = resolveSelectionActionPosition({
            bounds: viewport.getBoundingClientRect(),
            selectionRect: lastRect(rects) ?? captured.anchor.range.getBoundingClientRect(),
            pointer: pointerOnText ? pointer : null,
            viewport: { width: window.innerWidth, height: window.innerHeight },
          });
          publish({ ...captured, position, left: position.x, top: position.y });
          clamp();
        };
        const focusAction = (event: KeyboardEvent) => {
          if (
            event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing
            || event.defaultPrevented || snapshot === null || button === null || button.disabled
            || (event.target instanceof Node && button.contains(event.target))
          ) return;
          event.preventDefault();
          event.stopPropagation();
          button.focus({ preventScroll: true });
        };
        const owner = getViewport()?.ownerDocument ?? document;
        actions = observeSelectionActions({
          element: owner.body,
          getActionElement: () => snapshot === null ? null : button,
          onSelection: update,
          onDismiss: clear,
          onActionKeyDown: focusAction,
        });
      }
      return () => {
        listeners.delete(notify);
        if (listeners.size === 0) stop();
      };
    },
    getSnapshot: () => snapshot,
    attach(node: HTMLButtonElement) {
      button = node;
      clamp();
      return () => {
        if (button === node) button = null;
      };
    },
    dismiss() {
      actions?.cancel();
      clear();
    },
  };
}

const selectionStore = createSelectionStore();

/** Uses the first `getViewport` for this subscription's lifetime; pass a stable lookup when the viewport can change. */
export function useCitationSelection(getViewport: GetViewport, threadId: string) {
  const [stableGetViewport] = useState(() => getViewport);
  const subscribe = useCallback((notify: () => void) => selectionStore.subscribe(notify, stableGetViewport, threadId), [stableGetViewport, threadId]);
  const selection = useSyncExternalStore(subscribe, selectionStore.getSnapshot, selectionStore.getSnapshot);
  const attach = useCallback((button: HTMLButtonElement) => selectionStore.attach(button), []);
  const dismiss = useCallback(() => { selectionStore.dismiss(); }, []);
  return { selection, attach, dismiss };
}
