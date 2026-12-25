import { createContext, memo, use, useCallback, useContext, useRef, useState, type RefObject } from "react";
import { LegendList, type LegendListRef, type MaintainScrollAtEndOptions } from "@legendapp/list/react";
import { useTranslation } from "@bitsentry-ce/i18n";
import { ChatBubble } from "../../chat/ChatBubble";
import { CitationRevealContext, type CitationReveal } from "../../chat/CitationControls";
import { revealCitationInList } from "../../chat/citationDom";
import type { ChatMessage } from "../../chat/types";
import type { RunbookAuthoringProposalReview } from "../../services/contracts";
import { useLiveMessage } from "./liveMessageStore";
import { useIncidentSessionStore } from "./useIncidentAgentEvents";

// Same pinning as T3 Code's timeline: follow the newest output on every trigger, without animating.
const MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, footerLayout: false, itemLayout: true, layout: true },
} as const satisfies MaintainScrollAtEndOptions;

// T3 Code's follow re-arm band: streaming growth leaves the view a few pixels short for a frame before the follow
// scroll catches up, so "at the end" allows a small gap.
const FOLLOW_REARM_THRESHOLD_PX = 40;
// Back at the very end, following resumes even when a small move up never left the band.
const END_EPSILON_PX = 1;

const UP_KEYS = ["PageUp", "Home", "ArrowUp"];
const DOWN_KEYS = ["PageDown", "End", "ArrowDown"];

function endGap(state: ReturnType<LegendListRef["getState"]> | undefined): number | undefined {
  if (state === undefined) return undefined;
  return state.contentLength - state.scroll - state.scrollLength;
}

// Navigation keys aimed at the page body scroll the list the reader last pointed at, scrolled or focused.
let activeListNode: HTMLElement | null = null;

/** Whether a wheel or key scrolling `deltaY` at `target` moves the list rather than a scrollable element inside it. */
function isListScrollTarget(target: EventTarget | null, list: HTMLElement, deltaY: number): boolean {
  if (!(target instanceof Element) || !list.contains(target) || deltaY === 0) return false;
  for (let element: Element | null = target; element !== null && element !== list; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (style.overflowY !== "auto" && style.overflowY !== "scroll") continue;
    const canScroll = deltaY < 0 ? element.scrollTop > 0 : element.scrollTop < element.scrollHeight - element.clientHeight;
    if (canScroll || style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none") return false;
  }
  return true;
}

// The placeholder rows shown for an expired session have no id, so they fall back to the index.
function keyExtractor(msg: ChatMessage, index: number) {
  return msg.id ?? String(index);
}

function getItemType(msg: ChatMessage) {
  return msg.kind;
}

/** The incident's runbook drafts as they are now. */
export const RunbookDraftsContext = createContext<RunbookAuthoringProposalReview[]>([]);

const DRAFT_STATUS_KEYS = {
  pending_approval: "common.incidents.statusPendingApproval",
  approved: "common.incidents.statusApproved",
  rejected: "common.incidents.statusRejected",
  revision_requested: "common.incidents.statusRevisionRequested",
};

/** A reply about a draft was written before the engineer decided on it, so the draft's current status follows it. */
function DraftStatuses({ msg }: { msg: ChatMessage }) {
  const { t } = useTranslation();
  const drafts = use(RunbookDraftsContext).filter((draft) =>
    msg.kind === "agent" && msg.toolCalls.some((call) => [`"proposalId": "${draft.proposalId}"`, `"proposalId":"${draft.proposalId}"`].some((key) => call.output?.includes(key))));
  return drafts.map((draft) => (
    <p key={draft.proposalId} className="text-xs text-muted-foreground">{draft.proposedRunbook.title}: {t(DRAFT_STATUS_KEYS[draft.status])}</p>
  ));
}

/** Subscribes to the message's streamed text, so a text-only update renders this row and not the list. */
function LiveChatBubble({ msg, providerKey }: { msg: ChatMessage; providerKey: string | null }) {
  return <ChatBubble msg={useLiveMessage(msg)} providerKey={providerKey}><DraftStatuses msg={msg} /></ChatBubble>;
}

/**
 * The incident's chat rows, virtualized: only the visible rows and a small buffer are mounted. The list is the scroll
 * container, stays pinned to the end while a reply streams, and keeps its place when the reader scrolls up.
 * Streaming replaces only the changed message, so other rows keep their props and skip rendering.
 *
 * Following works like T3 Code's live follow: any wheel, touch, keyboard or scrollbar move away from the end stops it,
 * and it resumes when the reader enters the end band again, reaches the very end, or `scrollToEndRef` is called (send,
 * scroll-to-bottom). `onAtEndChange(false)` shows the scroll-to-bottom button: while following, outside the band;
 * otherwise, anywhere short of the very end.
 */
export interface IncidentMessageListProps {
  /** The incident; citations of its answers come back to this list. */
  threadId: string;
  messages: ChatMessage[];
  providerKey: string | null;
  listRef: RefObject<LegendListRef | null>;
  /** Sizes the spacer above the first row. */
  headerClassName: string;
  onAtEndChange: (atEnd: boolean) => void;
  /** Set to a function that resumes following and scrolls to the end. */
  scrollToEndRef?: RefObject<((options: { animated: boolean }) => void) | null>;
  /** Receives the list's reveal implementation for the page-level citation context. */
  citationRevealRef?: RefObject<CitationReveal | null>;
  /** Loads older history once the reader scrolls near the first row. */
  onStartReached?: () => void;
}

export const IncidentMessageList = memo(function IncidentMessageList({
  threadId,
  messages,
  providerKey,
  listRef,
  headerClassName,
  onAtEndChange,
  scrollToEndRef,
  citationRevealRef,
  onStartReached,
}: IncidentMessageListProps) {
  const { t } = useTranslation();
  const [liveFollow, setLiveFollow] = useState(true);
  const outerReveal = useContext(CitationRevealContext);
  // Read by scroll events that land before the render that applies `liveFollow`.
  const liveFollowRef = useRef(true);
  const inBandRef = useRef(true);
  // Whether the view left the very end since following stopped. A follow scroll still in flight when the reader
  // stops following lands at the very end, and must not resume it.
  const leftEndRef = useRef(false);

  // Going to a citation's source leaves the end, so following stops first and stays off while the reveal scrolls. A
  // source row outside the render window is not mounted, so the list scrolls to its message and highlights the quote
  // once the row mounts. A reveal that ends at the very end, for example one that needed no scroll, follows again.
  const stopRevealRef = useRef<(() => void) | null>(null);
  const revealingRef = useRef(0);
  const revealCountRef = useRef(0);
  const reveal = useCallback<CitationReveal>((citation, onSettled) => {
    const reveal = revealCountRef.current + 1;
    revealCountRef.current = reveal;
    revealingRef.current = reveal;
    liveFollowRef.current = false;
    leftEndRef.current = false;
    setLiveFollow(false);
    stopRevealRef.current = revealCitationInList({
      citation,
      messages: useIncidentSessionStore.getState().messagesMap[threadId] ?? [],
      list: listRef.current,
      onSettled: (outcome) => {
        onSettled(outcome);
        if (revealingRef.current !== reveal) return;
        revealingRef.current = 0;
        // A reveal the engineer cancelled by scrolling or pressing a key is their move; following stays off.
        if (outcome === "cancelled") return;
        const gap = endGap(listRef.current?.getState());
        if (gap !== undefined && gap <= END_EPSILON_PX && !liveFollowRef.current) {
          liveFollowRef.current = true;
          setLiveFollow(true);
        }
      },
    });
  }, [listRef, threadId]);
  const detachScrollListeners = useRef<(() => void) | null>(null);
  const attachList = useCallback((list: LegendListRef | null) => {
    detachScrollListeners.current?.();
    detachScrollListeners.current = null;
    listRef.current = list;
    if (citationRevealRef !== undefined) citationRevealRef.current = list === null ? null : reveal;
    if (scrollToEndRef !== undefined) {
      if (list === null) scrollToEndRef.current = null;
      else scrollToEndRef.current = ({ animated }: { animated: boolean }) => {
        inBandRef.current = true;
        liveFollowRef.current = true;
        setLiveFollow(true);
        void listRef.current?.scrollToEnd({ animated });
      };
    }
    if (list === null) {
      stopRevealRef.current?.();
      return;
    }
    const node = list.getScrollableNode();
    if (node === undefined) return;
    const stopFollowing = () => {
      if (!liveFollowRef.current) return;
      liveFollowRef.current = false;
      leftEndRef.current = false;
      setLiveFollow(false);
    };
    const markActive = () => { activeListNode = node; };
    // Only a gesture that can move the view away from the end stops following: a stop while pinned produces no
    // scroll event, so nothing would resume it.
    const contentScrollsUp = () => node.scrollHeight > node.clientHeight;
    const awayFromEnd = () => (endGap(listRef.current?.getState()) ?? 0) > FOLLOW_REARM_THRESHOLD_PX;
    const onWheel = (event: WheelEvent) => {
      markActive();
      if (event.ctrlKey || !isListScrollTarget(event.target, node, event.deltaY)) return;
      if (event.deltaY < 0 && contentScrollsUp()) stopFollowing();
    };
    // Touch direction isn't known here, so stop once the drag has carried the view out of the end band.
    const onTouchMove = () => { if (awayFromEnd()) stopFollowing(); };
    // Scrollbar drags send no wheel or touch events; they are the pointerdowns that target the list itself.
    const onPointerDown = (event: PointerEvent) => {
      markActive();
      if (event.target === node ? contentScrollsUp() : awayFromEnd()) stopFollowing();
    };
    // Keyboard scrolling bypasses wheel and pointer events. Focus can sit on body after clicking message text.
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const bodyTarget = target === document.body || target === document.documentElement;
      if (!node.contains(target) && !(bodyTarget && activeListNode === node)) return;
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])") !== null) return;
      const up = UP_KEYS.includes(event.key);
      if (!up && !DOWN_KEYS.includes(event.key)) return;
      if (node.contains(target) && target !== node && !isListScrollTarget(target, node, up ? -1 : 1)) return;
      if (up ? contentScrollsUp() : awayFromEnd()) stopFollowing();
    };
    node.addEventListener("wheel", onWheel, { passive: true });
    node.addEventListener("touchmove", onTouchMove, { passive: true });
    node.addEventListener("pointerdown", onPointerDown, { passive: true });
    node.addEventListener("touchstart", markActive, { passive: true });
    node.addEventListener("focusin", markActive);
    const owner = node.ownerDocument;
    owner.addEventListener("keydown", onKeyDown);
    detachScrollListeners.current = () => {
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("touchmove", onTouchMove);
      node.removeEventListener("pointerdown", onPointerDown);
      node.removeEventListener("touchstart", markActive);
      node.removeEventListener("focusin", markActive);
      owner.removeEventListener("keydown", onKeyDown);
      if (activeListNode === node) activeListNode = null;
    };
  }, [citationRevealRef, listRef, reveal, scrollToEndRef]);
  return (
    <CitationRevealContext.Provider value={outerReveal ?? reveal}>
    <div className="contents">
      <LegendList<ChatMessage>
        ref={attachList}
        data={messages}
        extraData={providerKey}
        keyExtractor={keyExtractor}
        getItemType={getItemType}
        // Rows sit in one centered reading column, the composer's width; the gutters stay 16px below 640px.
        renderItem={({ item }) => (
          <div className="mx-auto w-full max-w-[800px] space-y-3 pb-5" data-message-id={item.id}>
            <LiveChatBubble msg={item} providerKey={providerKey} />
          </div>
        )}
        estimatedItemSize={90}
        initialScrollAtEnd
        // Off while the reader is away from the end; within a whole viewport of the end Legend would otherwise re-pin.
        maintainScrollAtEnd={liveFollow ? MAINTAIN_SCROLL_AT_END : false}
        maintainScrollAtEndThreshold={1}
        maintainVisibleContentPosition
        onStartReached={onStartReached}
        // Rows hold local UI state, so a reused container remounts its row instead of handing it another message.
        recycleItems={false}
        onScroll={() => {
          const gap = endGap(listRef.current?.getState());
          if (gap === undefined) return;
          const inBand = gap <= FOLLOW_REARM_THRESHOLD_PX;
          const atVeryEnd = gap <= END_EPSILON_PX;
          const enteredBand = inBand && !inBandRef.current;
          inBandRef.current = inBand;
          if (!liveFollowRef.current) {
            if (!atVeryEnd) leftEndRef.current = true;
            if (revealingRef.current === 0 && (enteredBand || (atVeryEnd && leftEndRef.current))) {
              liveFollowRef.current = true;
              setLiveFollow(true);
            }
          }
          onAtEndChange(liveFollowRef.current ? inBand : atVeryEnd);
        }}
        // Legend sets overflow-x inline, so a class can't hide it; without this a long token scrolls the whole chat sideways.
        showsHorizontalScrollIndicator={false}
        // The list is the scroll container, so it takes focus for keyboard scrolling.
        tabIndex={0}
        aria-label={t("common.incidents.messageList")}
        className="page-enter absolute inset-0"
        contentContainerClassName="px-4 sm:px-6"
        ListHeaderComponent={<div className={headerClassName} />}
        // 24px under the last message so it never sits against the composer, even before the list settles at the end.
        ListFooterComponent={<div className="h-6" />}
      />
    </div>
    </CitationRevealContext.Provider>
  );
});
