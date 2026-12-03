import { useCallback, useSyncExternalStore } from "react";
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

interface SelectionStore {
  subscribe(notify: () => void): () => void;
  getSnapshot(): CitationSelection | null;
  attach(button: HTMLButtonElement): () => void;
  dismiss(): void;
}

const stores = new WeakMap<HTMLElement, Map<string, SelectionStore>>();
const emptySelection = null;

function lastRect(rects: DOMRectList): DOMRect | undefined {
  return rects.length > 0 ? Array.from(rects)[rects.length - 1] : undefined;
}

function createSelectionStore(viewport: HTMLElement, threadId: string): SelectionStore {
  let snapshot: CitationSelection | null = null;
  let button: HTMLButtonElement | null = null;
  const listeners = new Set<() => void>();
  let actions: ReturnType<typeof observeSelectionActions> | null = null;

  const publish = (next: CitationSelection | null) => {
    snapshot = next;
    listeners.forEach((notify) => { notify(); });
  };
  const clear = () => { publish(null); };
  const update = (pointer: SelectionActionPoint | null) => {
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
    const rect = button?.getBoundingClientRect();
    publish({
      ...captured,
      position,
      left: Math.max(8, Math.min(position.x, window.innerWidth - (rect?.width ?? 0) - 8)),
      top: Math.max(8, Math.min(position.y, window.innerHeight - (rect?.height ?? 0) - 8)),
    });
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
  const stop = () => {
    if (actions === null) return;
    document.removeEventListener("keydown", focusAction, true);
    document.removeEventListener("selectionchange", actions.selectionChanged);
    actions.dispose();
    actions = null;
  };

  return {
    subscribe(notify) {
      listeners.add(notify);
      if (listeners.size === 1 && actions === null) {
        actions = observeSelectionActions({
          element: viewport,
          getActionElement: () => snapshot === null ? null : button,
          onSelection: update,
          onDismiss: clear,
        });
        document.addEventListener("keydown", focusAction, true);
        document.addEventListener("selectionchange", actions.selectionChanged);
      }
      return () => {
        listeners.delete(notify);
        if (listeners.size === 0) stop();
      };
    },
    getSnapshot: () => snapshot,
    attach(node) {
      button = node;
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

function selectionStore(viewport: HTMLElement, threadId: string): SelectionStore {
  let forViewport = stores.get(viewport);
  if (forViewport === undefined) {
    forViewport = new Map();
    stores.set(viewport, forViewport);
  }
  let store = forViewport.get(threadId);
  if (store === undefined) {
    store = createSelectionStore(viewport, threadId);
    forViewport.set(threadId, store);
  }
  return store;
}

export function useCitationSelection(viewport: HTMLElement | null, threadId: string) {
  const store = viewport === null ? null : selectionStore(viewport, threadId);
  const subscribe = useCallback((notify: () => void) => store?.subscribe(notify) ?? (() => {}), [store]);
  const getSnapshot = useCallback(() => store?.getSnapshot() ?? emptySelection, [store]);
  const selection = useSyncExternalStore(subscribe, getSnapshot, () => emptySelection);
  const attach = useCallback((button: HTMLButtonElement) => store?.attach(button), [store]);
  const dismiss = useCallback(() => { store?.dismiss(); }, [store]);
  return { selection, attach, dismiss };
}
