// @vitest-environment jsdom

import React from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  expandCitationsForModel,
  findCitationRange,
  joinCitations,
  separateCitations,
  type AssistantCitation,
} from "@bitsentry-ce/core/features/chat/citations";
import { captureSelectionCitation, resolveCitationRange } from "@bitsentry-ce/components/chat/citationDom";
import {
  addIncidentCitation,
  readComposedDraft,
  useIncidentCitations,
  useIncidentDraftStore,
} from "@bitsentry-ce/components/investigation/incidents/incidentDraftStore";
import { CitationChip } from "@bitsentry-ce/components/chat/CitationControls";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key) => key);

beforeAll(() => {
  // jsdom has no layout; a selection only needs a rectangle to sit next to.
  const rect = { x: 0, y: 0, top: 10, left: 10, bottom: 20, right: 100, width: 90, height: 10, toJSON: () => ({}) };
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.checkVisibility ??= () => true;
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
});

describe("a citation's comment in the composer", () => {
  it("does not save a changed comment when Escape cancels it", () => {
    vi.useFakeTimers();
    const saved: Array<string | undefined> = [];
    function Harness() {
      const [open, setOpen] = React.useState(true);
      return <CitationChip citation={{ ...citation, comment: undefined }} onRemove={() => undefined} commentEditor={{ open, onOpenChange: setOpen, onCancel: () => { setOpen(false); }, onSave: (comment) => { saved.push(comment); } }} />;
    }
    render(<Harness />);
    const input = screen.getByPlaceholderText("common.chat.citations.commentPlaceholder");
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.keyDown(input, { key: "Escape" });
    act(() => { vi.runAllTimers(); });
    expect(screen.queryByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeNull();
    expect(saved).toEqual([]);
  });

  it("keeps a typed comment unsaved while the chip is hidden for a question and restores it when shown", () => {
    const saved: Array<string | undefined> = [];
    const commentEditor = { open: true, onOpenChange: () => undefined, onCancel: () => undefined, onSave: (comment?: string) => { saved.push(comment); } };
    const chip = (hidden: boolean) => <CitationChip citation={{ ...citation, comment: undefined }} onRemove={() => undefined} commentEditor={commentEditor} hidden={hidden} />;
    const { rerender } = render(chip(false));
    fireEvent.change(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder"), { target: { value: "Which host?" } });

    rerender(chip(true));

    expect(screen.queryByPlaceholderText("common.chat.citations.commentPlaceholder")).toBeNull();
    expect(saved).toEqual([]);

    rerender(chip(false));

    expect(screen.getByPlaceholderText("common.chat.citations.commentPlaceholder")).toHaveProperty("value", "Which host?");
    expect(saved).toEqual([]);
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
