import "@bitsentry-ce/components/desktop/desktop-index.css";
import React, { createRef, Profiler, type ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type { LegendListRef } from "@legendapp/list/react";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import { IncidentMessageList, RunbookDraftsContext } from "@bitsentry-ce/components/investigation/incidents/IncidentMessageList";
import type { RunbookAuthoringProposalReview } from "@bitsentry-ce/components/services/contracts";
import { joinCitations } from "@bitsentry-ce/core/features/chat/citations";
import { ChatBubble } from "@bitsentry-ce/components/chat/ChatBubble";
import { TestKeyI18nProvider } from "../helpers/TestKeyI18nProvider";
import { captureSelectionCitation, revealCitationInList, type CitationRevealOutcome } from "@bitsentry-ce/components/chat/citationDom";

const commits = new Map<string, number>();

function ProfiledBubble({ msg }: { msg: ChatMessage }): ReactNode {
  const id = `row:${msg.id ?? ""}`;
  return (
    <Profiler id={id} onRender={(_id, phase) => {
      const key = phase === "nested-update" ? `${id}#nested` : id;
      commits.set(key, (commits.get(key) ?? 0) + 1);
    }}>
      <ChatBubble msg={msg} providerKey={null} />
    </Profiler>
  );
}

function agentMessage(id: string, text: string): ChatMessage {
  return { id, kind: "agent", iterations: [], activeIterationId: null, toolCalls: [], finalText: text, status: "done" };
}

/** Alternating questions and answers; every seventh answer is several paragraphs long. */
function conversation(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, index): ChatMessage => {
    const id = `m${String(index)}`;
    if (index % 2 === 0) return { id, kind: "user", text: `question ${String(index)}` };
    const long = index % 7 === 0 ? `\n\n${"The disk on prod-db filled up overnight. ".repeat(30)}`.repeat(3) : "";
    return agentMessage(id, `answer ${String(index)}${long}`);
  });
}

/** Replaces the last message with a longer copy, like a streaming reply. */
function grow(messages: ChatMessage[], step: number): ChatMessage[] {
  const last = messages.at(-1);
  const id = last?.id ?? "last";
  return [...messages.slice(0, -1), agentMessage(id, `streamed ${id} step ${String(step)}\n\n${"More output from the agent. ".repeat(step * 6)}`)];
}

function mountList(initial: ChatMessage[], height = 600) {
  const listRef = createRef<LegendListRef>();
  const onAtEndChange = vi.fn();
  const view = (messages: ChatMessage[]) => (
    <TestKeyI18nProvider><TooltipProvider>
      <div style={{ position: "relative", height, width: 800 }}>
        <IncidentMessageList threadId="incident-1" messages={messages} providerKey={null} listRef={listRef} headerClassName="h-6" onAtEndChange={onAtEndChange} />
      </div>
    </TooltipProvider></TestKeyI18nProvider>
  );
  const { rerender } = render(view(initial));
  return {
    listRef,
    viewport: () => {
      const node = listRef.current?.getScrollableNode();
      if (node === undefined) throw new Error("list not mounted");
      return node;
    },
    rerender: (messages: ChatMessage[]) => { rerender(view(messages)); },
  };
}

const mountedRows = () => document.querySelectorAll("[data-message-id]");
const rowFor = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
const atBottom = (viewport: HTMLElement) => viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 2;
const nextFrame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve(); }); });

/** Waits until rows mounted by a scroll are measured and the offset holds for three frames. */
async function settle(viewport: HTMLElement) {
  await act(async () => {
    let still = 0;
    let last = Number.NaN;
    while (still < 3) {
      await nextFrame();
      still = viewport.scrollTop === last ? still + 1 : 0;
      last = viewport.scrollTop;
    }
  });
}

async function scrollTo(viewport: HTMLElement, top: number) {
  viewport.scrollTop = top;
  await settle(viewport);
}

/** Scrolls like a reader, with the mouse wheel. */
async function wheel(viewport: HTMLElement, deltaY: number) {
  await userEvent.wheel(viewport, { delta: { y: deltaY } });
  await settle(viewport);
}

/** Rerenders with a longer last message and waits until the new text is laid out. */
async function streamStep(list: ReturnType<typeof mountList>, messages: ChatMessage[], step: number) {
  const next = grow(messages, step);
  list.rerender(next);
  const id = next.at(-1)?.id ?? "";
  await vi.waitFor(() => { expect(rowFor(id)?.textContent).toContain(`step ${String(step)}`); });
  await act(nextFrame);
  return next;
}

afterEach(() => {
  cleanup();
  commits.clear();
});

describe("incident message list", () => {
  it("mounts only the rows around the viewport", async () => {
    const messages = conversation(500);
    const list = mountList(messages);
    await vi.waitFor(() => { expect(rowFor("m499")).not.toBeNull(); });
    await vi.waitFor(() => { expect(atBottom(list.viewport())).toBe(true); });

    const mounted = mountedRows().length;
    console.info(`mounted rows for 500 messages: ${String(mounted)}`);
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(60);
  });

  it("re-renders only the streaming chat bubble", async () => {
    const messages = conversation(30);
    const view = (rows: ChatMessage[]) => (
      <TestKeyI18nProvider><TooltipProvider>
        <div>{rows.map((msg) => <ProfiledBubble key={msg.id} msg={msg} />)}</div>
      </TooltipProvider></TestKeyI18nProvider>
    );
    const { rerender } = render(view(messages));
    await act(nextFrame);
    commits.clear();

    let current = messages;
    for (let step = 1; step <= 50; step += 1) {
      current = [...current.slice(0, -1), agentMessage("m29", `answer 29${" more".repeat(step)}`)];
      rerender(view(current));
    }
    expect(document.body.textContent).toContain(`answer 29${" more".repeat(50)}`);

    const earlier = messages.slice(0, -1).flatMap((msg) => [`row:${msg.id ?? ""}`, `row:${msg.id ?? ""}#nested`]);
    expect(earlier.filter((id) => commits.has(id))).toEqual([]);
    const streamed = (commits.get("row:m29") ?? 0) + (commits.get("row:m29#nested") ?? 0);
    expect(streamed).toBeGreaterThan(0);
    expect(streamed).toBeLessThanOrEqual(50);
  });

  it("copies with Enter and Space on the focused button", async () => {
    const writeText = vi.fn(async () => undefined);
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const view = render(<TestKeyI18nProvider><TooltipProvider><ChatBubble msg={agentMessage("m1", "Keyboard answer")} /></TooltipProvider></TestKeyI18nProvider>);
      const copy = view.getByRole("button", { name: "common.markdown.copyResponseMarkdown" });
      copy.focus();

      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard("{Space}");

      expect(writeText).toHaveBeenCalledTimes(2);
      expect(writeText).toHaveBeenCalledWith("Keyboard answer");
    } finally {
      if (previousClipboard === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", previousClipboard);
    }
  });

  it("stays pinned to the newest output while a reply streams", async () => {
    let messages = conversation(60);
    const list = mountList(messages);
    await vi.waitFor(() => { expect(atBottom(list.viewport())).toBe(true); });

    for (let step = 1; step <= 20; step += 1) {
      messages = await streamStep(list, messages, step);
      await expect.poll(() => atBottom(list.viewport())).toBe(true);
    }
  });

  it("stops following when the reader scrolls up and resumes at the end", async () => {
    let messages = conversation(60);
    const list = mountList(messages);
    const viewport = list.viewport();
    await vi.waitFor(() => { expect(atBottom(viewport)).toBe(true); });
    messages = await streamStep(list, messages, 1);

    await wheel(viewport, -600);
    await vi.waitFor(() => { expect(list.listRef.current?.getState().isAtEnd).toBe(false); });
    const readingAt = viewport.scrollTop;
    messages = await streamStep(list, messages, 2);
    await act(nextFrame);
    expect(viewport.scrollTop).toBe(readingAt);
    expect(atBottom(viewport)).toBe(false);

    await wheel(viewport, viewport.scrollHeight);
    await vi.waitFor(() => { expect(list.listRef.current?.getState().isAtEnd).toBe(true); });
    await streamStep(list, messages, 3);
    await expect.poll(() => atBottom(viewport)).toBe(true);
  });

  it("resumes following when the reader returns to the end after a small scroll up", async () => {
    let messages = conversation(60);
    const list = mountList(messages);
    const viewport = list.viewport();
    await vi.waitFor(() => { expect(atBottom(viewport)).toBe(true); });
    messages = await streamStep(list, messages, 1);

    await wheel(viewport, -20);
    expect(atBottom(viewport)).toBe(false);
    await wheel(viewport, 100);
    expect(atBottom(viewport)).toBe(true);
    for (let step = 2; step <= 5; step += 1) {
      messages = await streamStep(list, messages, step);
      await expect.poll(() => atBottom(viewport)).toBe(true);
    }
  });

  it("keeps following a streaming reply after going to a quote that needed no scroll", async () => {
    const quote = { threadId: "incident-1", sourceId: "m1:final", text: "answer 1", start: 0, end: 8, prefix: "", suffix: "" };
    let messages: ChatMessage[] = [{ id: "m0", kind: "user", text: joinCitations([quote], "question 0") }, agentMessage("m1", "answer 1"), agentMessage("m2", "answer 2")];
    const list = mountList(messages);
    const viewport = list.viewport();
    await vi.waitFor(() => { expect(rowFor("m1")?.textContent).toContain("answer 1"); });

    await userEvent.click(document.querySelector<HTMLElement>('[aria-label="common.chat.citations.goToQuote"]')!);
    for (let step = 1; step <= 20; step += 1) {
      messages = await streamStep(list, messages, step);
    }
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight * 1.5);
    await expect.poll(() => atBottom(viewport)).toBe(true);
  });

  it("stays put when the reader scrolls away while going to a quote", async () => {
    const quote = { threadId: "incident-1", sourceId: "m55:final", text: "answer 55", start: 0, end: 9, prefix: "", suffix: "" };
    let messages: ChatMessage[] = [...conversation(60), { id: "m60", kind: "user", text: joinCitations([quote], "question 60") }, agentMessage("m61", "answer 61")];
    const list = mountList(messages);
    const viewport = list.viewport();
    await vi.waitFor(() => { expect(atBottom(viewport)).toBe(true); });

    document.querySelector<HTMLElement>('[aria-label="common.chat.citations.goToQuote"]')!.click();
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
    const readingAt = viewport.scrollTop;
    for (let step = 1; step <= 6; step += 1) {
      messages = await streamStep(list, messages, step);
    }
    expect(atBottom(viewport)).toBe(false);
    expect(Math.abs(viewport.scrollTop - readingAt)).toBeLessThan(2);
  });

  it("unfolds a collapsed table to show a quote in one of its folded rows", async () => {
    const rows = Array.from({ length: 12 }, (_, index) => `| host-${String(index + 1).padStart(2, "0")} | ok |`).join("\n");
    const quote = { threadId: "incident-1", sourceId: "m1:final", text: "host-11", start: 0, end: 7, prefix: "", suffix: "" };
    mountList([{ id: "m0", kind: "user", text: "Which hosts?" }, agentMessage("m1", `| Host | State |\n| --- | --- |\n${rows}`), { id: "m2", kind: "user", text: joinCitations([quote], "And this one?") }]);
    await vi.waitFor(() => { expect(rowFor("m1")?.textContent).toContain("host-01"); });
    const folded = () => [...document.querySelectorAll("td")].find((cell) => cell.textContent === "host-11");
    expect(folded()?.checkVisibility()).toBe(false);

    await userEvent.click(document.querySelector<HTMLElement>('[aria-label="common.chat.citations.goToQuote"]')!);

    await vi.waitFor(() => { expect(folded()?.checkVisibility()).toBe(true); });
    await vi.waitFor(() => { expect(CSS.highlights.has("bitsentry-citation")).toBe(true); }, { timeout: 4000 });
  });

  it("keeps the first visible row in place when a row above it grows", async () => {
    const messages = conversation(120);
    const list = mountList(messages);
    const viewport = list.viewport();
    await vi.waitFor(() => { expect(atBottom(viewport)).toBe(true); });
    // Scroll up like a reader. A programmatic scroll leaves live follow on, so a late re-pin to the end could move the
    // view away from the rows picked below before the test changes anything.
    await wheel(viewport, -viewport.scrollHeight / 2);

    const top = () => viewport.getBoundingClientRect().top;
    const rows = () => [...mountedRows()] as HTMLElement[];
    // The first visible row (the one spanning the top edge) and a mounted row entirely above it.
    let aboveId = "";
    let anchorId = "";
    await vi.waitFor(() => {
      expect(atBottom(viewport)).toBe(false);
      const anchorIndex = rows().findIndex((row) => row.getBoundingClientRect().bottom > top());
      aboveId = rows()[anchorIndex - 1]?.dataset.messageId ?? "";
      anchorId = rows()[anchorIndex]?.dataset.messageId ?? "";
      expect(aboveId).not.toBe("");
      expect(anchorId).not.toBe("");
    });
    const offset = () => (rowFor(anchorId)?.getBoundingClientRect().top ?? Number.NaN) - top();
    const before = offset();
    const aboveHeight = rowFor(aboveId)?.getBoundingClientRect().height ?? 0;

    const longer = "Much longer now. ".repeat(200);
    const grow = (msg: ChatMessage): ChatMessage => (msg.kind === "user" ? { ...msg, text: longer } : agentMessage(aboveId, longer));
    list.rerender(messages.map((msg) => (msg.id === aboveId ? grow(msg) : msg)));
    await vi.waitFor(() => { expect(rowFor(aboveId)?.getBoundingClientRect().height).toBeGreaterThan(aboveHeight + 100); });
    await act(nextFrame);

    expect(Math.abs(offset() - before)).toBeLessThanOrEqual(2);
  });

  it("shows a draft as approved under the reply that asked for it", async () => {
    const draft: RunbookAuthoringProposalReview = {
      proposalId: "draft-1", artifactId: "artifact-1", artifactVersion: 1, isLatest: true, kind: "create_new_runbook", status: "approved", approvalRequired: false, saved: true,
      supportsOperationApproval: false, validation: { valid: true, errors: [], warnings: [] }, operationDiffs: [], nextStep: "",
      proposedRunbook: { id: "rb-1", title: "Disk check", description: "", revisionNumber: 1, actionCount: 0, actions: [] },
    };
    const output = JSON.stringify({ ...draft, status: "pending_approval" }, null, 2);
    const reply: ChatMessage = { id: "m1", kind: "agent", iterations: [], activeIterationId: null, toolCalls: [{ toolCallId: "tc1", toolName: "propose_runbook_create", state: "done", output }], finalText: "The draft is pending.", status: "done" };
    const { findByText } = render(
      <TestKeyI18nProvider><TooltipProvider><RunbookDraftsContext value={[draft]}>
        <div style={{ position: "relative", height: 600, width: 800 }}>
          <IncidentMessageList threadId="incident-1" messages={[reply]} providerKey={null} listRef={createRef<LegendListRef>()} headerClassName="h-6" onAtEndChange={vi.fn()} />
        </div>
      </RunbookDraftsContext></TooltipProvider></TestKeyI18nProvider>,
    );
    expect((await findByText(/^Disk check: /)).textContent).toBe("Disk check: common.incidents.statusApproved");
  });

  it("keeps a failed tool call's details open when its row scrolls out and back", async () => {
    const failed: ChatMessage = {
      id: "m1",
      kind: "agent",
      iterations: [{ id: "i1", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:01Z", text: "", toolCallIds: ["tc1"], status: "done" }],
      activeIterationId: null,
      toolCalls: [{ toolCallId: "tc1", toolName: "ssh_exec", state: "failed", error: JSON.stringify({ code: "INVALID_INPUT", message: "The host is missing.", issues: [{ path: "host", message: "Required" }] }) }],
      finalText: null,
      status: "done",
    };
    const list = mountList(conversation(120).map((msg) => (msg.id === "m1" ? failed : msg)));
    const viewport = list.viewport();
    await vi.waitFor(() => { expect(atBottom(viewport)).toBe(true); });
    // Scrolls to the top until the failed row is mounted; rows measured late can still move the offset.
    const rowAtTop = () => vi.waitFor(() => {
      viewport.scrollTop = 0;
      const row = rowFor("m1");
      if (row === null || row === undefined) throw new Error("failed tool row not mounted");
      return row;
    });

    // The timeline shows the call as one line; its details open below it.
    const toolLine = (await rowAtTop()).querySelector<HTMLElement>('[role="button"][aria-expanded]');
    if (toolLine === null) throw new Error("tool call line not rendered");
    await userEvent.click(toolLine);
    const details = await vi.waitFor(() => {
      const found = rowFor("m1")?.querySelector("details");
      if (found === null || found === undefined) throw new Error("tool call details not shown");
      return found;
    });
    const summary = details.querySelector("summary");
    if (summary === null) throw new Error("details summary not rendered");
    await userEvent.click(summary);
    await vi.waitFor(() => { expect(rowFor("m1")?.querySelector("details")?.open).toBe(true); });

    await scrollTo(viewport, viewport.scrollHeight);
    await vi.waitFor(() => { expect(rowFor("m1")).toBeNull(); });
    expect((await rowAtTop()).querySelector("details")?.open).toBe(true);
  });
});

describe("going to a quote in a collapsed table", () => {
  const hostRows = (count: number) => Array.from({ length: count }, (_, index) => `| host-${String(index + 1).padStart(2, "0")} | ok |`).join("\n");
  const cells = (text: string) => [...document.querySelectorAll("td")].filter((cell) => cell.firstChild?.textContent === text);
  const collapsedTables = () => [...document.querySelectorAll('[data-collapsed="true"]')];
  const highlightedCell = () => {
    const ranges = [...(CSS.highlights.get("bitsentry-citation") ?? [])];
    return ranges[0]?.startContainer.parentElement?.closest("td") ?? null;
  };

  async function citeCell(markdown: string, pickCell: () => HTMLTableCellElement, hooks: { beforeCite?: () => Promise<void>; beforeReveal?: () => Promise<void> } = {}) {
    const messages: ChatMessage[] = [{ id: "m0", kind: "user", text: "Which hosts?" }, agentMessage("m1", markdown)];
    const list = mountList(messages, 900);
    const viewport = list.viewport();
    await vi.waitFor(() => { expect(document.querySelector("td")).not.toBeNull(); });
    await settle(viewport);
    await hooks.beforeCite?.();
    const cell = pickCell();
    expect(cell.checkVisibility()).toBe(true);
    const range = document.createRange();
    range.selectNodeContents(cell.firstChild!);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const captured = captureSelectionCitation(viewport, "incident-1");
    selection.removeAllRanges();
    if (captured === null) throw new Error("selection not captured");
    await hooks.beforeReveal?.();
    const outcomes: CitationRevealOutcome[] = [];
    revealCitationInList({ citation: captured.citation, messages, list: list.listRef.current, onSettled: (outcome) => { outcomes.push(outcome); } });
    await vi.waitFor(() => { expect(outcomes).toHaveLength(1); }, { timeout: 5000 });
    return outcomes[0];
  }

  it("marks a visible row of a folded run in place, leaving the message's collapsed tables collapsed", async () => {
    const markdown = `| Host | State |\n| --- | --- |\n${hostRows(12)}\n\n| Worker | Action |\n| --- | --- |\n| worker-us | ok |\n${"| worker-eu | restart |\n".repeat(8)}| worker-ap | ok |`;
    const outcome = await citeCell(markdown, () => cells("worker-eu")[0]);
    expect(outcome).toBe("highlighted");
    expect(highlightedCell()).toBe(cells("worker-eu")[0]);
    expect(collapsedTables()).toHaveLength(2);
  });

  it("marks the last visible row of a long table in place when its text also appears below the table", async () => {
    const outcome = await citeCell(`| Host | State |\n| --- | --- |\n${hostRows(12)}\n\nReboot host-05 first.`, () => cells("host-05")[0]);
    expect(outcome).toBe("highlighted");
    expect(highlightedCell()).toBe(cells("host-05")[0]);
    expect(collapsedTables()).toHaveLength(1);
  });

  it("still unfolds only the table with a quote in a folded row, even when a visible row has the same text", async () => {
    const nodeRows = Array.from({ length: 12 }, (_, index) => `| node-${String(index + 1)} | a |`).join("\n");
    const unrelated = `| Node | Zone |\n| --- | --- |\n${nodeRows}`;
    const markdown = `${unrelated}\n\n| Host | State |\n| --- | --- |\n| db-main | primary |\n${hostRows(10)}\n| db-main | primary |`;
    const toggle = () => document.querySelectorAll<HTMLElement>(".chat-markdown-table-rows")[1];
    const outcome = await citeCell(markdown, () => cells("db-main")[1], {
      beforeCite: async () => {
        await userEvent.click(toggle());
        await vi.waitFor(() => { expect(cells("db-main")[1].checkVisibility()).toBe(true); });
      },
      beforeReveal: async () => {
        await userEvent.click(toggle());
        await vi.waitFor(() => { expect(cells("db-main")[1].checkVisibility()).toBe(false); });
      },
    });
    expect(outcome).toBe("highlighted");
    expect(highlightedCell()).toBe(cells("db-main")[1]);
    expect(collapsedTables()).toHaveLength(1);
    expect(collapsedTables()[0].textContent).toContain("node-1");
  });
});
