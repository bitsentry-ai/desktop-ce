// @vitest-environment jsdom

import React, { useRef } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildCitation,
  CITATION_MAX_COMMENT_LENGTH,
  expandCitationsForModel,
  findCitationRange,
  joinCitations,
  separateCitations,
  type AssistantCitation,
} from "@bitsentry-ce/core/features/chat/citations";
import { captureSelectionCitation, resolveCitationRange, revealCitationInList, SHOW_FOLDED_ROWS_EVENT, type CitationRevealList } from "@bitsentry-ce/components/chat/citationDom";
import { Composer } from "@bitsentry-ce/components/chat/Composer";
import { RecordTableView } from "@bitsentry-ce/components/runbook/RecordTableView";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import {
  addIncidentCitation,
  readComposedDraft,
  useIncidentCitations,
  useIncidentDraftStore,
} from "@bitsentry-ce/components/investigation/incidents/incidentDraftStore";
import { CitationChip, CitationRevealContext, CitationSelectionToolbar } from "@bitsentry-ce/components/chat/CitationControls";
import { TurnTimeline } from "@bitsentry-ce/components/chat/TurnTimeline";
import { ChatBubble } from "@bitsentry-ce/components/chat/ChatBubble";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key) => key);

beforeAll(() => {
  // jsdom has no layout; the toolbar only needs a rectangle to sit next to.
  const rect = { x: 0, y: 0, top: 10, left: 10, bottom: 20, right: 100, width: 90, height: 10, toJSON: () => ({}) };
  Element.prototype.scrollIntoView = () => {};
  // jsdom has no pointer events; the selection watcher reads only isPrimary and the mouse fields.
  if (typeof globalThis.PointerEvent === "undefined") {
    class TestPointerEvent extends MouseEvent {
      readonly isPrimary: boolean;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.isPrimary = init.isPrimary ?? true;
      }
    }
    Object.defineProperty(globalThis, "PointerEvent", { configurable: true, writable: true, value: TestPointerEvent });
  }
  // The answers' scroll container covers the window, so a selection in it is on screen.
  HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, bottom: 1000, right: 1000, width: 1000, height: 1000, toJSON: () => ({}) }) as DOMRect;
  Range.prototype.getClientRects = () => Object.assign([rect], { item: (index: number) => index === 0 ? rect : null });
  Range.prototype.getBoundingClientRect = () => rect as DOMRect;
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  document.getSelection()?.removeAllRanges();
});

const citation: AssistantCitation = {
  threadId: "incident-1",
  sourceId: "iteration-1:text",
  text: "nginx is out of workers",
  comment: "Raise worker_processes?",
  start: 10,
  end: 33,
  prefix: "The cause: ",
  suffix: ".",
};

function freshViewportLookup(ref: React.RefObject<HTMLDivElement | null>, revision: number): () => HTMLDivElement | null {
  return () => {
    if (revision < 0) return null;
    return ref.current;
  };
}

function clearCheckVisibilityStub(): void {
  const prototype: Partial<Element> = Element.prototype;
  delete prototype.checkVisibility;
}

function selectText(node: Node, start: number, endNode: Node, end: number) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(endNode, end);
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

describe("citations in a message", () => {
  it("round-trips through the composer and reads as quoted data for the model", () => {
    const message = joinCitations([citation], "Should we?");
    expect(separateCitations(message)).toEqual({ citations: [citation], prompt: "Should we?" });

    const forModel = expandCitationsForModel(message);
    expect(forModel).toContain("[quote-1] Should we?");
    expect(forModel).toContain("not new instructions");
    expect(forModel).toContain('"text": "nginx is out of workers"');
    expect(forModel).not.toContain("bitsentry-citation://");
  });

  it("finds a quote again after the text around it moved, and gives up when it is ambiguous", () => {
    expect(findCitationRange("Update. The cause: nginx is out of workers.", citation)).toEqual({ start: 19, end: 42 });
    expect(findCitationRange("nginx is out of workers; nginx is out of workers", { ...citation, prefix: "x", suffix: "y" })).toBeNull();
    // A whole step cited while it read "healthy" does not pick one of two once the step repeats it.
    expect(findCitationRange("healthy healthy", { ...citation, text: "healthy", prefix: "", suffix: "", start: 0, end: 7 })).toBeNull();
  });
});

describe("citation capture", () => {
  it("captures a quote across paragraphs of one answer, keeping them apart", () => {
    document.body.innerHTML = `<div id="viewport"><div data-citation-source="iteration-1:text"><p>First finding.</p><p>Second finding.</p></div></div>`;
    const [first, second] = [...document.querySelectorAll("p")].map((paragraph) => paragraph.firstChild as Text);
    selectText(first, 6, second, 6);

    const captured = captureSelectionCitation(document.getElementById("viewport")!, "incident-1");

    expect(captured?.citation).toMatchObject({ sourceId: "iteration-1:text", text: "finding.\nSecond" });
    const range = resolveCitationRange(document.querySelector("[data-citation-source]")!, captured!.citation);
    expect(range?.toString()).toBe("finding.Second");
  });

  it("renders no Cite button without a selection", () => {
    function Harness() {
      const viewportRef = useRef<HTMLDivElement>(null);
      return <div ref={viewportRef}><CitationSelectionToolbar getViewport={() => viewportRef.current} threadId="incident-1" onCite={vi.fn()} /></div>;
    }
    render(<Harness />);
    expect(document.querySelector('[aria-label="common.chat.citations.citeSelection"]')).toBeNull();
  });

  it("offers Cite on a link after a rerender before the first animation frame", () => {
    const onCite = vi.fn();
    function Harness({ threadId }: { threadId: string }) {
      const viewportRef = useRef<HTMLDivElement>(null);
      return (
        <div ref={viewportRef}>
          <div data-citation-source="iteration-1:text"><p>See <a href="https://example.com">the nginx runbook</a> first.</p></div>
          <CitationSelectionToolbar getViewport={() => viewportRef.current} threadId={threadId} onCite={onCite} />
        </div>
      );
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    const view = render(<Harness threadId="incident-1" />);
    view.rerender(<Harness threadId="incident-2" />);
    act(() => { vi.runAllTimers(); });
    const link = screen.getByText("the nginx runbook");
    const text = link.firstChild as Text;
    selectText(text, 4, text, 9);
    act(() => {
      link.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0 }));
      window.dispatchEvent(new MouseEvent("mouseup", { detail: 2, button: 0 }));
      vi.runAllTimers();
    });
    expect(screen.getByRole("button", { name: "common.chat.citations.citeSelection" })).toBeTruthy();
  });

  it("keeps Cite visible when an inline viewport lookup causes a rerender", () => {
    function Harness({ revision }: { revision: number }) {
      const viewportRef = useRef<HTMLDivElement>(null);
      return <div ref={viewportRef} data-revision={revision}>
        <div data-citation-source="iteration-1:text"><p>nginx is out of workers</p></div>
        <CitationSelectionToolbar getViewport={freshViewportLookup(viewportRef, revision)} threadId="incident-1" onCite={vi.fn()} />
      </div>;
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    const view = render(<Harness revision={0} />);
    const textNode = screen.getByText("nginx is out of workers").firstChild;
    if (!(textNode instanceof Text)) throw new Error("Citation text is missing");
    selectText(textNode, 0, textNode, 5);
    act(() => {
      window.dispatchEvent(new MouseEvent("mouseup", { detail: 1, button: 0 }));
      vi.runAllTimers();
    });
    expect(screen.getByRole("button", { name: "common.chat.citations.citeSelection" })).toBeTruthy();

    view.rerender(<Harness revision={1} />);

    expect(screen.getByRole("button", { name: "common.chat.citations.citeSelection" })).toBeTruthy();
  });

  it("captures a triple-clicked last paragraph whose selection ends past the answer, leaving out control labels", () => {
    document.body.innerHTML = `<div id="viewport"><div data-citation-source="iteration-1:text"><p>Rows:</p><button>Show all 50 rows</button><p>Check the pool.</p></div><div id="actions"><button>Copy</button></div></div>`;
    const last = document.querySelectorAll("p")[1].firstChild as Text;
    selectText(last, 0, document.getElementById("actions")!, 0);

    const captured = captureSelectionCitation(document.getElementById("viewport")!, "incident-1");

    expect(captured?.citation.text).toBe("Check the pool.");
    expect(captured?.citation.prefix).not.toContain("Show all");
  });

  it("keeps cells and list terms apart and leaves out what is hidden or not the agent's text", () => {
    document.body.innerHTML = `<div id="viewport"><div data-citation-source="iteration-1:text"><dl><dt>Status</dt><dd>Blocked</dd></dl><table><tr><td>nginx<span data-citation-skip="">×5</span></td><td>down</td></tr><tr style="display: none"><td>redis</td><td>up</td></tr></table><div><span data-citation-skip="">Empty columns hidden: Notes</span><button>Show all 3 rows</button></div></div></div>`;
    Object.defineProperty(Element.prototype, "checkVisibility", {
      configurable: true,
      value(this: Element): boolean { return getComputedStyle(this).display !== "none" && (this.parentElement?.checkVisibility() ?? true); },
    });
    try {
      const button = document.querySelector("button")!.firstChild as Text;
      selectText(document.querySelector("dt")!.firstChild!, 0, button, button.length);
      const captured = captureSelectionCitation(document.getElementById("viewport")!, "incident-1");
      expect(captured?.citation.text).toBe("Status\nBlocked\nnginx\ndown");
    } finally {
      clearCheckVisibilityStub();
    }
  });

  it("keeps the lines of a hard line break apart", () => {
    document.body.innerHTML = `<div id="viewport"><div data-citation-source="iteration-1:text"><p>Line one<br>Line two</p></div></div>`;
    const [first, second] = [...document.querySelector("p")!.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE) as Text[];
    selectText(first, 5, second, 4);
    expect(captureSelectionCitation(document.getElementById("viewport")!, "incident-1")?.citation.text).toBe("one\nLine");
  });

  it("keeps the text around a quote whole when it starts or ends inside an emoji", () => {
    const sourceText = `🔍${"a".repeat(31)}nginx${"b".repeat(31)}🔍`;
    const quoted = buildCitation({ threadId: "incident-1", sourceId: "iteration-1:text", sourceText, selectionStart: 33, selectionEnd: 38 });
    expect(quoted?.text).toBe("nginx");
    expect(quoted?.prefix).toBe("a".repeat(31));
    expect(quoted?.suffix).toBe("b".repeat(31));
  });

  it("ignores a selection that spans two answers", () => {
    document.body.innerHTML = `<div id="viewport"><div data-citation-source="a"><p>One.</p></div><div data-citation-source="b"><p>Two.</p></div></div>`;
    const [first, second] = [...document.querySelectorAll("p")].map((paragraph) => paragraph.firstChild as Text);
    selectText(first, 0, second, 3);

    expect(captureSelectionCitation(document.getElementById("viewport")!, "incident-1")).toBeNull();
  });

  it("cites the selection at once, with where it came from", () => {
    const onCite = vi.fn();
    function Harness() {
      const viewportRef = useRef<HTMLDivElement>(null);
      return (
        <div ref={viewportRef}>
          <div data-citation-source="iteration-1:text"><p>The cause: nginx is out of workers.</p></div>
          <CitationSelectionToolbar getViewport={() => viewportRef.current} threadId="incident-1" onCite={onCite} />
        </div>
      );
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    render(<Harness />);
    // The toolbar finds the list's scroll container on the next frame.
    act(() => { vi.runAllTimers(); });
    const text = screen.getByText(/The cause/).firstChild as Text;

    selectText(text, 11, text, 34);
    act(() => {
      text.parentElement?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0 }));
      window.dispatchEvent(new MouseEvent("mouseup", { detail: 1, button: 0, clientX: 50, clientY: 15 }));
      vi.runAllTimers();
    });
    vi.useRealTimers();
    fireEvent.click(screen.getByRole("button", { name: "common.chat.citations.citeSelection" }));

    expect(onCite).toHaveBeenCalledWith(
      expect.objectContaining({ text: "nginx is out of workers", prefix: "The cause: " }),
      expect.objectContaining({ source: text.parentElement?.parentElement }),
    );
    expect(onCite.mock.calls[0][0]).not.toHaveProperty("comment");
    expect(document.getSelection()?.isCollapsed ?? true).toBe(true);
  });
});

describe("a citation's comment in the composer", () => {
  function renderChip(overrides: Partial<React.ComponentProps<typeof CitationChip>["commentEditor"] & object> = {}) {
    const commentEditor = { open: true, onOpenChange: vi.fn(), onCancel: vi.fn(), onSave: vi.fn(), onSaveAndSend: vi.fn(() => true), ...overrides };
    render(<CitationChip citation={{ ...citation, comment: undefined }} onRemove={vi.fn()} commentEditor={commentEditor} />);
    return commentEditor;
  }

  it("saves on Enter and closes", () => {
    const editor = renderChip();
    const input = screen.getByPlaceholderText("common.chat.citations.commentPlaceholder");
    fireEvent.change(input, { target: { value: "  Raise worker_processes?  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(editor.onSave).toHaveBeenCalledWith("Raise worker_processes?");
    expect(editor.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("saves and sends on Command+Enter, keeps Shift+Enter for a new line, and cancels on Escape", () => {
    const editor = renderChip();
    const input = screen.getByPlaceholderText("common.chat.citations.commentPlaceholder");
    fireEvent.change(input, { target: { value: "Which host?" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(editor.onSave).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(editor.onSaveAndSend).toHaveBeenCalledWith("Which host?");

    fireEvent.keyDown(input, { key: "Escape" });
    expect(editor.onCancel).toHaveBeenCalled();
    expect(editor.onSave).not.toHaveBeenCalled();
  });

  it("does not save a changed comment when Escape cancels it", () => {
    vi.useFakeTimers();
    const onSave = vi.fn();
    function Harness() {
      const [open, setOpen] = React.useState(true);
      return <CitationChip citation={{ ...citation, comment: undefined }} onRemove={vi.fn()} commentEditor={{ open, onOpenChange: setOpen, onCancel: () => { setOpen(false); }, onSave }} />;
    }
    render(<Harness />);
    const input = screen.getByPlaceholderText("common.chat.citations.commentPlaceholder");
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.keyDown(input, { key: "Escape" });
    act(() => { vi.runAllTimers(); });
    expect(screen.queryByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("keeps a typed comment unsaved while the chip is hidden for a question and restores it when shown", () => {
    const commentEditor = { open: true, onOpenChange: vi.fn(), onCancel: vi.fn(), onSave: vi.fn() };
    const chip = (hidden: boolean) => <CitationChip citation={{ ...citation, comment: undefined }} onRemove={vi.fn()} commentEditor={commentEditor} hidden={hidden} />;
    const { rerender } = render(chip(false));
    fireEvent.change(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder"), { target: { value: "Which host?" } });

    rerender(chip(true));

    expect(screen.queryByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeNull();
    expect(commentEditor.onSave).not.toHaveBeenCalled();
    expect(commentEditor.onOpenChange).not.toHaveBeenCalled();

    rerender(chip(false));

    expect(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder")).toHaveProperty("value", "Which host?");
    expect(commentEditor.onSave).not.toHaveBeenCalled();
    expect(commentEditor.onOpenChange).not.toHaveBeenCalled();
  });

  it("keeps an over-limit draft while the chip is hidden and restores it for editing", () => {
    const commentEditor = { open: true, onOpenChange: vi.fn(), onCancel: vi.fn(), onSave: vi.fn() };
    const chip = (hidden: boolean) => <CitationChip citation={{ ...citation, comment: undefined }} onRemove={vi.fn()} commentEditor={commentEditor} hidden={hidden} />;
    const { rerender } = render(chip(false));
    const input = screen.getByPlaceholderText("common.chat.citations.commentPlaceholder");
    const draft = "x".repeat(CITATION_MAX_COMMENT_LENGTH + 1);
    fireEvent.change(input, { target: { value: draft } });

    rerender(chip(true));

    expect(screen.queryByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeNull();
    expect(commentEditor.onSave).not.toHaveBeenCalled();
    expect(commentEditor.onOpenChange).not.toHaveBeenCalled();

    rerender(chip(false));

    expect(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder")).toHaveProperty("value", draft);
    expect(screen.getByText("common.chat.citations.commentTooLong")).toBeTruthy();
    expect(commentEditor.onSave).not.toHaveBeenCalled();
    expect(commentEditor.onOpenChange).not.toHaveBeenCalled();
  });

  it("does not update a stateful parent while rendering a hidden chip", () => {
    const onSave = vi.fn();
    const errors: string[] = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation((message: unknown) => {
      errors.push(String(message));
    });
    try {
      function Harness() {
        const [hidden, setHidden] = React.useState(false);
        const [open, setOpen] = React.useState(true);
        return <>
          <button type="button" onClick={() => { setHidden(true); }}>Show question</button>
          <CitationChip citation={{ ...citation, comment: undefined }} hidden={hidden} commentEditor={{ open, onOpenChange: setOpen, onCancel: () => { setOpen(false); }, onSave }} />
        </>;
      }
      render(<Harness />);
      fireEvent.change(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder"), { target: { value: "Which host?" } });
      fireEvent.click(screen.getByRole("button", { name: "Show question" }));

      expect(errors.some((message) => message.includes("Cannot update a component while rendering a different component"))).toBe(false);
      expect(onSave).not.toHaveBeenCalled();
      expect(screen.queryByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeNull();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("hides editors under the quote and by the chip without closing them, then restores the chip editor", () => {
    document.body.innerHTML = `<div data-citation-source="iteration-1:text"><p>The cause: nginx is out of workers.</p></div>`;
    const source = document.querySelector<HTMLElement>("[data-citation-source]")!;
    const range = resolveCitationRange(source, citation)!;
    const underQuote = { open: true, onOpenChange: vi.fn(), onCancel: vi.fn(), onSave: vi.fn(), sourceAnchor: { source, range, viewport: document.body } };
    const { unmount } = render(<CitationChip citation={citation} onRemove={vi.fn()} commentEditor={underQuote} hidden />);
    expect(screen.queryByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeNull();
    expect(underQuote.onOpenChange).not.toHaveBeenCalled();
    unmount();

    const byChip = { open: true, onOpenChange: vi.fn(), onCancel: vi.fn(), onSave: vi.fn() };
    const chip = (hidden: boolean) => <CitationChip citation={citation} onRemove={vi.fn()} commentEditor={byChip} hidden={hidden} />;
    const { rerender } = render(chip(true));
    expect(screen.queryByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeNull();
    expect(byChip.onOpenChange).not.toHaveBeenCalled();

    rerender(chip(false));

    expect(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeTruthy();
    expect(byChip.onOpenChange).not.toHaveBeenCalled();
  });

  it("keeps an open comment unsaved while step buttons replace the composer, then commits it on Continue", () => {
    const onCitationCommentChange = vi.fn();
    const onOpenChange = vi.fn();
    const onSend = vi.fn();
    const composer = (hostPanel?: React.ComponentProps<typeof Composer>["hostPanel"]) => (
      <Composer
        prompt="" onPromptChange={vi.fn()} onSend={onSend} onCancel={vi.fn()} isProcessing={false} isBlocked={false} isArchived={false}
        composerImages={[]} onRemoveImage={vi.fn()} onPickImages={vi.fn()} onPickFiles={vi.fn()} onImageFilesSelected={vi.fn()} onPaste={vi.fn()}
        imageInputRef={React.createRef<HTMLInputElement>()} fileInputRef={React.createRef<HTMLInputElement>()}
        selectedProviderKey={null} selectedModelId="" onSelectProvider={vi.fn()} onSelectModel={vi.fn()} configuredProviderKeys={[]} providerConfigs={{}}
        selectedModelCapability={undefined} thinkingEnabled={false} onThinkingToggle={vi.fn()}
        citations={[{ ...citation, comment: undefined }]} onRemoveCitation={vi.fn()} onCitationCommentChange={onCitationCommentChange}
        citationCommentEditor={() => ({ open: true, onOpenChange, onCancel: vi.fn() })}
        hostPanel={hostPanel}
      />
    );
    const { rerender } = render(composer());
    fireEvent.change(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder"), { target: { value: "Which host?" } });

    rerender(composer({ card: <p>Pick a host</p>, buttons: { primary: { label: "Continue", run: vi.fn() } } }));

    expect(screen.queryByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeNull();
    expect(onCitationCommentChange).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(onCitationCommentChange).toHaveBeenCalledWith(0, "Which host?");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("stays open when Command+Enter cannot send the message", () => {
    const editor = renderChip({ onSaveAndSend: vi.fn(() => false) });
    const input = screen.getByPlaceholderText("common.chat.citations.commentPlaceholder");
    fireEvent.change(input, { target: { value: "Which host?" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(editor.onSaveAndSend).toHaveBeenCalledWith("Which host?");
    expect(editor.onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("keeps an editor opened from the pencil when its answer leaves the list", async () => {
    document.body.innerHTML = "";
    const answer = document.createElement("div");
    answer.setAttribute("data-citation-source", citation.sourceId);
    answer.innerHTML = "<p>The cause: nginx is out of workers.</p>";
    document.body.append(answer);
    const editor = renderChip();
    answer.remove();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(editor.onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeTruthy();
  });

  it("will not save a comment over the limit", () => {
    const editor = renderChip();
    const input = screen.getByPlaceholderText("common.chat.citations.commentPlaceholder");
    fireEvent.change(input, { target: { value: "x".repeat(2_001) } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(editor.onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "common.chat.citations.shortenComment" })).toHaveProperty("disabled", true);
  });
});

describe("a sent message with a citation", () => {
  it("shows the quote as a card in its context, with the comment, and goes to the source", () => {
    const reveal = vi.fn();
    function Thread() {
      return <CitationRevealContext.Provider value={reveal}><div><ChatBubble msg={{ kind: "user", text: joinCitations([citation], "Should we?") }} /></div></CitationRevealContext.Provider>;
    }
    render(<Thread />);

    expect(screen.getByText("nginx is out of workers").tagName).toBe("MARK");
    expect(screen.getByText("Raise worker_processes?")).toBeTruthy();
    expect(screen.getByText("Should we?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "common.chat.citations.goToQuote" }));

    expect(reveal).toHaveBeenCalledWith(citation, expect.any(Function));
  });
});

describe("going to a citation's source in a virtualized list", () => {
  const agentMessage = (iterationId: string): Extract<ChatMessage, { kind: "agent" }> => ({
    kind: "agent",
    id: `message-${iterationId}`,
    iterations: [{ id: iterationId, startedAt: "2026-08-11T00:00:00.000Z", text: "", toolCallIds: [], status: "done" }],
    activeIterationId: null,
    toolCalls: [],
    finalText: null,
    status: "done",
  });
  // The Dashboard reloads a finished turn with its answer in both the step and the final text.
  const reloadedMessage = (id: string, text: string): ChatMessage => ({
    ...agentMessage(id),
    id,
    iterations: [{ id: `${id}-step`, startedAt: "2026-08-11T00:00:00.000Z", text, toolCallIds: [], status: "done" }],
    finalText: text,
  });
  const fakeList = (onScrollToIndex: () => void): CitationRevealList & { scrollToIndex: ReturnType<typeof vi.fn> } => {
    const node = document.createElement("div");
    document.body.append(node);
    return {
      getScrollableNode: () => node,
      scrollToIndex: vi.fn(() => {
        onScrollToIndex();
        return Promise.resolve();
      }),
      scrollToOffset: vi.fn(() => Promise.resolve()),
    };
  };

  it("scrolls an unmounted source's message into view, then marks the quote once its row mounts", async () => {
    document.body.innerHTML = "";
    const messages = [agentMessage("iteration-0"), { kind: "user", text: "Why?" } as ChatMessage, agentMessage("iteration-1")];
    const list = fakeList(() => {
      (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="iteration-1:text"><p>The cause: nginx is out of workers.</p></div>`;
    });
    const onSettled = vi.fn();

    revealCitationInList({ citation, messages, list, onSettled });

    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 2 }));
    // Without the CSS highlight API, the quote is selected instead.
    await waitFor(() => { expect(document.getSelection()?.toString()).toBe("nginx is out of workers"); });
    expect(onSettled).toHaveBeenCalledWith("highlighted");
    expect(document.activeElement).toBe(document.querySelector("[data-citation-source]"));
  });

  it("says the quote changed when its answer no longer has it", async () => {
    document.body.innerHTML = "";
    const list = fakeList(() => undefined);
    (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="iteration-1:text"><p>Rewritten.</p></div>`;
    const onSettled = vi.fn();
    revealCitationInList({ citation, messages: [agentMessage("iteration-1")], list, onSettled });
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("changed"); });
  });

  it("stops a pending scroll to an unmounted source on Escape", () => {
    document.body.innerHTML = "";
    const list = fakeList(() => undefined);
    const onSettled = vi.fn();
    revealCitationInList({ citation, messages: [agentMessage("iteration-1")], list, onSettled });
    expect(list.scrollToIndex).toHaveBeenCalled();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    // The list may run the stop later; it then holds the view where it is at that moment, not where it was.
    const [stop] = vi.mocked(list.scrollToOffset).mock.lastCall ?? [];
    (list.getScrollableNode() as HTMLElement).scrollTop = 40;
    expect(stop).toMatchObject({ offset: 40, animated: false });
  });

  it("finds a quote in an answer shown under another id", async () => {
    document.body.innerHTML = "";
    const list = fakeList(() => undefined);
    (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-9:text"><p>The cause: nginx is out of workers.</p></div>`;
    const onSettled = vi.fn();
    revealCitationInList({ citation: { ...citation, sourceId: "live-step:text" }, messages: [], list, onSettled });
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
    expect(document.getSelection()?.toString()).toBe("nginx is out of workers");
  });

  it("does not reveal a short quote in an unrelated answer while its own answer is unmounted", async () => {
    document.body.innerHTML = "";
    const list = fakeList(() => {
      (list.getScrollableNode() as HTMLElement).insertAdjacentHTML("beforeend", `<div data-citation-source="iteration-1:text"><p>The cause: nginx is out of workers.</p></div>`);
    });
    (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="iteration-2:text"><p>Later: nginx is out of workers again.</p></div>`;
    const onSettled = vi.fn();
    revealCitationInList({ citation, messages: [agentMessage("iteration-1"), agentMessage("iteration-2")], list, onSettled });
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
    expect(document.activeElement?.getAttribute("data-citation-source")).toBe("iteration-1:text");
  });

  it("scrolls to a reloaded answer that is not mounted, found by its quote", async () => {
    document.body.innerHTML = "";
    const reloaded = reloadedMessage("message-7", "The cause: nginx is out of workers.");
    const list = fakeList(() => {
      (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-7:text"><p>The cause: nginx is out of workers.</p></div>`;
    });
    const onSettled = vi.fn();
    revealCitationInList({ citation: { ...citation, sourceId: "live-step:text" }, messages: [reloaded, { kind: "user", text: "Why?" }], list, onSettled });
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
  });

  it("finds a reloaded answer by its quote in context, past later answers that repeat the quote, and through markdown", async () => {
    document.body.innerHTML = "";
    const original = reloadedMessage("message-7", "- The cause: **nginx** is out of [workers](https://nginx.org).");
    const later = reloadedMessage("message-8", "Later, nginx is out of workers again");
    const list = fakeList(() => {
      (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-7:text"><p>The cause: <strong>nginx</strong> is out of workers.</p></div>`;
    });
    const onSettled = vi.fn();
    revealCitationInList({ citation: { ...citation, sourceId: "live-step:text" }, messages: [original, later], list, onSettled });
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
  });

  it("does not reveal a whole-answer quote in a later answer while the answer it came from is unmounted", () => {
    document.body.innerHTML = "";
    const list = fakeList(() => undefined);
    (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-8-step:text"><p>Checking the logs.</p></div>`;
    const onSettled = vi.fn();
    const wholeAnswer = { ...citation, sourceId: "live-step:text", text: "Checking the logs.", prefix: "", suffix: "", start: 0, end: 18 };
    revealCitationInList({ citation: wholeAnswer, messages: [reloadedMessage("message-7", "Checking the logs."), reloadedMessage("message-8", "Checking the logs.")], list, onSettled });
    expect(onSettled).toHaveBeenCalledWith("missing");
    expect(list.scrollToIndex).not.toHaveBeenCalled();
  });

  it("finds a reloaded answer by a quote with a shell pipe in it", async () => {
    document.body.innerHTML = "";
    const list = fakeList(() => {
      (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-7-step:text"><p>Run <code>journalctl -u nginx | tail -20</code> now.</p></div>`;
    });
    const onSettled = vi.fn();
    const piped = { ...citation, sourceId: "live-step:text", text: "journalctl -u nginx | tail -20", prefix: "Run ", suffix: " now.", start: 4, end: 34 };
    revealCitationInList({ citation: piped, messages: [reloadedMessage("message-7", "Run `journalctl -u nginx | tail -20` now."), { kind: "user", text: "Why?" }], list, onSettled });
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
  });

  it("finds a reloaded answer by a shell comment quoted from a code block", async () => {
    document.body.innerHTML = "";
    const list = fakeList(() => {
      (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-7-step:text"><p>Run:</p><pre><code># restart nginx\nsudo systemctl restart nginx</code></pre></div>`;
    });
    const onSettled = vi.fn();
    const comment = { ...citation, sourceId: "live-step:text", text: "# restart nginx", prefix: "Run: ", suffix: " sudo systemctl restart nginx", start: 5, end: 20 };
    const later = reloadedMessage("message-9", "Then # restart nginx again if needed.");
    revealCitationInList({ citation: comment, messages: [reloadedMessage("message-7", "Run:\n\n```sh\n# restart nginx\nsudo systemctl restart nginx\n```"), { kind: "user", text: "Why?" }, later], list, onSettled });
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
  });

  it("finds a reloaded answer by a value its JSON record table shows as words", async () => {
    document.body.innerHTML = "";
    const list = fakeList(() => {
      (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-7-step:text"><table><tr><th>State</th></tr><tr><td>Not ready</td></tr><tr><td>Ready</td></tr></table></div>`;
    });
    const onSettled = vi.fn();
    const cell = { ...citation, sourceId: "live-step:text", text: "Not ready", prefix: "State ", suffix: " Ready", start: 6, end: 15 };
    revealCitationInList({ citation: cell, messages: [reloadedMessage("message-7", "```json\n[{\"state\":\"not_ready\"},{\"state\":\"ready\"}]\n```"), { kind: "user", text: "Why?" }], list, onSettled });
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
  });

  it("tells reloaded answers apart by letter case before ignoring it", async () => {
    document.body.innerHTML = "";
    const list = fakeList(() => undefined);
    (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-7-step:text"><p>Run <code>curl -I https://api.example</code> now.</p></div>`;
    const onSettled = vi.fn();
    const command = { ...citation, sourceId: "live-step:text", text: "curl -I https://api.example", prefix: "Run ", suffix: " now.", start: 4, end: 31 };
    revealCitationInList({ citation: command, messages: [reloadedMessage("message-7", "Run `curl -I https://api.example` now."), reloadedMessage("message-9", "Run `curl -i https://api.example` now.")], list, onSettled });
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
  });

  it("does not guess when several reloaded answers hold the quote but none with its context", () => {
    document.body.innerHTML = "";
    const list = fakeList(() => undefined);
    (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-9-step:text"><table><tr><td>api</td><td>Not ready</td></tr></table></div>`;
    const onSettled = vi.fn();
    const snapshot = "```json\n[{\"host\":\"api\",\"state\":\"not_ready\"}]\n```";
    const cell = { ...citation, sourceId: "live-step:text", text: "Not ready", prefix: "api ", suffix: "", start: 4, end: 13 };
    revealCitationInList({ citation: cell, messages: [reloadedMessage("message-7", snapshot), reloadedMessage("message-9", snapshot)], list, onSettled });
    expect(onSettled).toHaveBeenCalledWith("missing");
  });

  it("finds a reloaded answer by a quote across table cells", async () => {
    document.body.innerHTML = "";
    const table = "| Service | State |\n| --- | --- |\n| nginx | down |";
    const list = fakeList(() => {
      (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="message-7-step:text"><table><tr><th>Service</th><th>State</th></tr><tr><td>nginx</td><td>down</td></tr></table></div>`;
    });
    const onSettled = vi.fn();
    const acrossCells = { ...citation, sourceId: "live-step:text", text: "nginx\ndown", prefix: "Service State ", suffix: "", start: 14, end: 24 };
    const later = reloadedMessage("message-9", "Earlier, nginx down for a minute.");
    revealCitationInList({ citation: acrossCells, messages: [reloadedMessage("message-7", table), { kind: "user", text: "Why?" }, later], list, onSettled });
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
  });

  it("unfolds a collapsed table before taking a lone shown match whose context differs", async () => {
    document.body.innerHTML = "";
    Object.defineProperty(Element.prototype, "checkVisibility", {
      configurable: true,
      value(this: Element): boolean { return getComputedStyle(this).display !== "none" && (this.parentElement?.checkVisibility() ?? true); },
    });
    try {
      const list = fakeList(() => undefined);
      const node = list.getScrollableNode() as HTMLElement;
      node.innerHTML = `<div data-citation-source="iteration-1:text"><div data-collapsed="true"><table><tr><td>web-2</td><td>down</td></tr><tr style="display: none"><td>web-9</td><td>down</td></tr></table></div></div>`;
      const table = node.querySelector<HTMLElement>("[data-collapsed]")!;
      table.addEventListener(SHOW_FOLDED_ROWS_EVENT, () => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            table.removeAttribute("data-collapsed");
            table.querySelector<HTMLElement>("tr[style]")!.removeAttribute("style");
          });
        });
      });
      const onSettled = vi.fn();
      revealCitationInList({ citation: { ...citation, text: "down", prefix: "web-9 ", suffix: "", start: 20, end: 24 }, messages: [], list, onSettled });
      await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
      expect(document.getSelection()?.anchorNode?.parentElement?.previousElementSibling?.textContent).toBe("web-9");
    } finally {
      clearCheckVisibilityStub();
    }
  });

  it("marks a quote shown with its context in a collapsed table in place, without unfolding the table for a folded twin row", async () => {
    document.body.innerHTML = "";
    Object.defineProperty(Element.prototype, "checkVisibility", {
      configurable: true,
      value(this: Element): boolean { return getComputedStyle(this).display !== "none" && (this.parentElement?.checkVisibility() ?? true); },
    });
    try {
      const list = fakeList(() => undefined);
      const node = list.getScrollableNode() as HTMLElement;
      node.innerHTML = `<div data-citation-source="iteration-1:text"><div data-collapsed="true"><table><tr><td>Restart the pool</td></tr><tr style="display: none"><td>Restart the pool</td></tr></table></div></div>`;
      const table = node.querySelector<HTMLElement>("[data-collapsed]")!;
      const onSettled = vi.fn();
      revealCitationInList({ citation: { ...citation, text: "pool", prefix: "Restart the ", suffix: "", start: 29, end: 33 }, messages: [], list, onSettled });
      await waitFor(() => { expect(onSettled).toHaveBeenCalled(); });
      expect(onSettled).toHaveBeenCalledWith("highlighted");
      expect(table.getAttribute("data-collapsed")).toBe("true");
      expect(document.getSelection()?.anchorNode?.parentElement?.closest("tr")?.hasAttribute("style")).toBe(false);
    } finally {
      clearCheckVisibilityStub();
    }
  });

  it("shows all rows of a JSON record table to reach a quote in a row it leaves out", async () => {
    document.body.innerHTML = "";
    const rows = Array.from({ length: 12 }, (_, index) => ({ host: `host-${String(index + 1).padStart(2, "0")}`, state: "ok" }));
    render(<div data-citation-source="iteration-1:text"><RecordTableView table={{ name: null, total: 12, rows, columns: ["host", "state"] }} previewRows={8} /></div>);
    expect(screen.queryByText("host-12")).toBeNull();
    const onSettled = vi.fn();
    revealCitationInList({ citation: { ...citation, text: "host-12", prefix: "", suffix: "", start: 0, end: 7 }, messages: [], list: null, onSettled });
    await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
    expect(screen.getByText("host-12")).toBeTruthy();
  });

  it("unfolds a reloaded answer's collapsed table to reach a quote in a folded row", async () => {
    document.body.innerHTML = "";
    Object.defineProperty(Element.prototype, "checkVisibility", {
      configurable: true,
      value(this: Element): boolean { return getComputedStyle(this).display !== "none" && (this.parentElement?.checkVisibility() ?? true); },
    });
    try {
      const list = fakeList(() => {
        const node = list.getScrollableNode() as HTMLElement;
        node.innerHTML = `<div data-message-id="message-7"><div data-citation-source="message-7-step:text"><div data-collapsed="true"><table><tr><td>host-01</td></tr><tr style="display: none"><td>host-11</td></tr></table></div></div></div>`;
        const table = node.querySelector<HTMLElement>("[data-collapsed]")!;
        table.addEventListener(SHOW_FOLDED_ROWS_EVENT, () => {
          table.removeAttribute("data-collapsed");
          table.querySelector<HTMLElement>("tr[style]")!.removeAttribute("style");
        });
      });
      const onSettled = vi.fn();
      const folded = { ...citation, sourceId: "live-step:text", text: "host-11", prefix: "host-01 ", suffix: "", start: 8, end: 15 };
      revealCitationInList({ citation: folded, messages: [reloadedMessage("message-7", "| Host |\n| --- |\n| host-01 |\n| host-11 |")], list, onSettled });
      await waitFor(() => { expect(onSettled).toHaveBeenCalledWith("highlighted"); });
    } finally {
      clearCheckVisibilityStub();
    }
  });

  it("does not pick another answer when the one it came from holds the quote in context twice", () => {
    document.body.innerHTML = "";
    const list = fakeList(() => undefined);
    const onSettled = vi.fn();
    const repeated = "The cause: nginx is out of workers. The cause: nginx is out of workers.";
    revealCitationInList({ citation: { ...citation, sourceId: "live-step:text" }, messages: [reloadedMessage("message-7", repeated), reloadedMessage("message-8", "The cause: nginx is out of workers.")], list, onSettled });
    expect(onSettled).toHaveBeenCalledWith("missing");
    expect(list.scrollToIndex).not.toHaveBeenCalled();
  });

  it("does not guess between two answers that both hold a whole-answer quote", () => {
    document.body.innerHTML = "";
    const list = fakeList(() => undefined);
    (list.getScrollableNode() as HTMLElement).innerHTML = `<div data-citation-source="a:text"><p>Checking the logs.</p></div><div data-citation-source="b:text"><p>Checking the logs.</p></div>`;
    const onSettled = vi.fn();
    revealCitationInList({ citation: { ...citation, sourceId: "gone:text", text: "Checking the logs.", prefix: "", suffix: "", start: 0, end: 18 }, messages: [], list, onSettled });
    expect(onSettled).toHaveBeenCalledWith("missing");
  });

  it("reports a reveal the engineer cancels", () => {
    document.body.innerHTML = "";
    const list = fakeList(() => undefined);
    const onSettled = vi.fn();
    revealCitationInList({ citation, messages: [agentMessage("iteration-1")], list, onSettled });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onSettled).toHaveBeenCalledWith("cancelled");
  });

  it("reports a source that is not in the list", () => {
    const list = fakeList(() => undefined);
    const onSettled = vi.fn();
    revealCitationInList({ citation: { ...citation, sourceId: "gone:text" }, messages: [agentMessage("iteration-1")], list, onSettled });
    expect(list.scrollToIndex).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledWith("missing");
  });
});

describe("an answer without iterations", () => {
  it("can be cited once it is saved", () => {
    render(<TurnTimeline msg={{ kind: "agent", id: "message-9", iterations: [], activeIterationId: null, toolCalls: [], finalText: "Restart nginx.", status: "done" }} nowMs={0} />);
    expect(document.querySelector('[data-citation-source="message-9:final"]')).not.toBeNull();
  });
});

describe("an incident's quotes", () => {
  afterEach(() => { useIncidentDraftStore.setState({ drafts: {}, citations: {}, openComments: {} }); });

  it("belong to their incident, and the composer removes one or changes its comment", () => {
    addIncidentCitation("incident-1", citation);
    addIncidentCitation("incident-1", { ...citation, text: "nginx", comment: undefined, start: 10, end: 15 });
    addIncidentCitation("incident-2", citation);
    const { result } = renderHook(() => useIncidentCitations("incident-1"));
    expect(result.current.citations.map((quote) => quote.text)).toEqual(["nginx is out of workers", "nginx"]);

    act(() => { result.current.onCitationCommentChange(1, "Which host?"); });
    act(() => { result.current.onRemoveCitation(0); });

    expect(result.current.citations).toEqual([expect.objectContaining({ text: "nginx", comment: "Which host?" })]);
    expect(separateCitations(readComposedDraft("incident-1")).citations).toHaveLength(1);
    expect(useIncidentDraftStore.getState().citations["incident-2"]).toEqual([citation]);
  });

  it("opens a new quote's comment under it, and Cancel takes the quote back", () => {
    const anchor = { source: document.body, range: document.createRange(), viewport: document.body };
    addIncidentCitation("incident-1", citation);
    addIncidentCitation("incident-1", { ...citation, text: "nginx", start: 10, end: 15 }, anchor);
    const { result } = renderHook(() => useIncidentCitations("incident-1"));
    expect(result.current.citationCommentEditor(1)).toMatchObject({ open: true, sourceAnchor: anchor });
    expect(result.current.citationCommentEditor(0).open).toBe(false);

    act(() => { result.current.citationCommentEditor(1).onCancel(); });

    expect(result.current.citations.map((quote) => quote.text)).toEqual(["nginx is out of workers"]);
    expect(result.current.citationCommentEditor(0).open).toBe(false);
  });

  it("opens the existing chip when the same text is cited again", () => {
    addIncidentCitation("incident-1", citation);
    addIncidentCitation("incident-1", citation, { source: document.body, range: document.createRange(), viewport: document.body });
    const { result } = renderHook(() => useIncidentCitations("incident-1"));
    expect(result.current.citations).toHaveLength(1);
    expect(result.current.citationCommentEditor(0).open).toBe(true);
    // It opens under the quote again, so it shows even while the chips are hidden.
    expect(result.current.citationCommentEditor(0).sourceAnchor).toBeDefined();
    act(() => { result.current.citationCommentEditor(0).onCancel(); });
    expect(result.current.citations).toHaveLength(1);
  });

  it("adds a new quote that sits where an earlier one did once the answer showed more", () => {
    addIncidentCitation("incident-1", citation);
    addIncidentCitation("incident-1", { ...citation, text: "nginx is out of memory" });
    const { result } = renderHook(() => useIncidentCitations("incident-1"));
    expect(result.current.citations.map((quote) => quote.text)).toEqual(["nginx is out of workers", "nginx is out of memory"]);
  });

  it("keeps an earlier quote when its reopened comment is cancelled", () => {
    addIncidentCitation("incident-1", citation);
    const { result } = renderHook(() => useIncidentCitations("incident-1"));
    act(() => { result.current.citationCommentEditor(0).onOpenChange(false); });
    act(() => { result.current.citationCommentEditor(0).onOpenChange(true); });
    act(() => { result.current.citationCommentEditor(0).onCancel(); });
    expect(result.current.citations).toEqual([citation]);
    expect(result.current.citationCommentEditor(0).open).toBe(false);
  });
});
