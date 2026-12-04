// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatBubble } from "@bitsentry-ce/components/chat/ChatBubble";
import { Composer, type ComposerProps } from "@bitsentry-ce/components/chat/Composer";
import { ComposerBlockedNotice } from "@bitsentry-ce/components/chat/ComposerBlockedNotice";
import { ResponseStalledBadge } from "@bitsentry-ce/components/chat/ResponseStalledBadge";
import { isTurnStalled, TURN_STALL_AFTER_MS } from "@bitsentry-ce/components/chat/turnTimelineRows";
import { TurnStopContext } from "@bitsentry-ce/components/chat/turnStop";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import type { ModelCatalogEntry } from "@bitsentry-ce/core/features/llm/modelCatalog";
import { TooltipProvider } from "@bitsentry-ce/components/ui/tooltip";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key, values) =>
  values === undefined ? key : `${key}(${Object.values(values).join(",")})`,
);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type AgentMessage = Extract<ChatMessage, { kind: "agent" }>;

const startedAt = "2026-10-19T10:00:00.000Z";
const startedMs = Date.parse(startedAt);

function runningTurn(): AgentMessage {
  return {
    id: "turn-1",
    kind: "agent",
    iterations: [{ id: "i1", startedAt, text: "", toolCallIds: [], status: "thinking" }],
    activeIterationId: "i1",
    toolCalls: [],
    finalText: null,
    status: "thinking",
  };
}

/** The avatar's activity dot, shown only while a turn works. */
function activityDot(container: HTMLElement) {
  return container.querySelector("span.rounded-full.bg-primary\\/70");
}

function renderComposer(ui: React.ReactElement) {
  return render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
}

function renderAt(nowMs: number, ui: React.ReactElement) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowMs);
  return render(<TooltipProvider>{ui}</TooltipProvider>);
}

describe("a running turn's state", () => {
  it("reads as stalled only after a running turn records nothing for the stall window", () => {
    const turn = runningTurn();
    expect(isTurnStalled(turn, startedMs + TURN_STALL_AFTER_MS)).toBe(false);
    expect(isTurnStalled(turn, startedMs + TURN_STALL_AFTER_MS + 1)).toBe(true);
    expect(isTurnStalled({ ...turn, status: "done" }, startedMs + TURN_STALL_AFTER_MS * 10)).toBe(false);
    expect(isTurnStalled({ ...turn, iterations: [] }, startedMs + TURN_STALL_AFTER_MS * 10)).toBe(false);
  });

  it("keeps the activity dot while the turn works", () => {
    const { container } = renderAt(startedMs + 60_000, <ChatBubble msg={runningTurn()} providerKey={null} />);
    expect(screen.getByText(/common.incidents.workingFor/)).toBeTruthy();
    expect(activityDot(container)).not.toBeNull();
  });

  it("shows a stalled turn as a warning with its elapsed time and stop, without activity or spinner", () => {
    const stop = vi.fn();
    const { container } = renderAt(
      startedMs + 24 * 60 * 60_000,
      <TurnStopContext value={stop}>
        <ChatBubble msg={runningTurn()} providerKey={null} />
      </TurnStopContext>,
    );

    const label = screen.getByText("common.incidentDetail.replyStalled");
    const row = label.closest('[role="status"]');
    expect(row?.querySelector("svg.lucide-triangle-alert")).not.toBeNull();
    expect(activityDot(container)).toBeNull();
    expect(container.querySelector(".animate-spin")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "common.incidentDetail.stop" }));
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("the header's response badge", () => {
  const user: ChatMessage = { kind: "user", text: "Why is the disk full?" };

  const status = <span>Incident completed</span>;

  it("shows the stall beside the incident status while the latest reply is stalled", () => {
    renderAt(startedMs + 24 * 60 * 60_000, <ResponseStalledBadge messages={[user, runningTurn()]}>{status}</ResponseStalledBadge>);
    expect(screen.getByText("common.incidentDetail.responseStalled")).toBeTruthy();
    expect(screen.getByText("Incident completed")).toBeTruthy();
  });

  it("keeps the incident status for a reply still inside the stall window, a finished reply, or no reply", () => {
    const { rerender } = renderAt(startedMs + 60_000, <ResponseStalledBadge messages={[runningTurn()]}>{status}</ResponseStalledBadge>);
    expect(screen.queryByText("common.incidentDetail.responseStalled")).toBeNull();
    expect(screen.getByText("Incident completed")).toBeTruthy();

    vi.setSystemTime(startedMs + 24 * 60 * 60_000);
    rerender(<TooltipProvider><ResponseStalledBadge messages={[{ ...runningTurn(), status: "done" }]}>{status}</ResponseStalledBadge></TooltipProvider>);
    expect(screen.queryByText("common.incidentDetail.responseStalled")).toBeNull();
    expect(screen.getByText("Incident completed")).toBeTruthy();

    rerender(<TooltipProvider><ResponseStalledBadge messages={[user]}>{status}</ResponseStalledBadge></TooltipProvider>);
    expect(screen.queryByText("common.incidentDetail.responseStalled")).toBeNull();
    expect(screen.getByText("Incident completed")).toBeTruthy();
  });
});

describe("the answer action row", () => {
  it("copies the latest markdown after the answer changes", () => {
    const writeText = vi.fn(async () => undefined);
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const reply = (text: string): AgentMessage => ({ ...runningTurn(), iterations: [], activeIterationId: null, finalText: text, status: "done" });
      const view = (text: string) => <TooltipProvider><ChatBubble msg={reply(text)} /></TooltipProvider>;
      const { rerender } = render(view("First answer"));
      rerender(view("Latest answer"));

      fireEvent.click(screen.getByRole("button", { name: "common.markdown.copyResponseMarkdown" }));

      expect(writeText).toHaveBeenCalledWith("Latest answer");
    } finally {
      if (previousClipboard === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", previousClipboard);
    }
  });

  it("shows the copy button's Radix tooltip on focus", async () => {
    const reply: AgentMessage = { ...runningTurn(), iterations: [], activeIterationId: null, finalText: "The disk is full.", status: "done" };
    render(
      <TooltipProvider>
        <ChatBubble msg={reply} />
      </TooltipProvider>,
    );

    fireEvent.focus(screen.getByRole("button", { name: "common.markdown.copyResponseMarkdown" }));

    expect((await screen.findByRole("tooltip")).textContent).toBe("common.markdown.copyResponseMarkdown");
  });

  it("puts the host's actions on the copy row of a finished reply", () => {
    const reply: AgentMessage = { ...runningTurn(), iterations: [], activeIterationId: null, finalText: "The disk is full.", status: "done" };
    render(
      <TooltipProvider>
        <ChatBubble msg={reply} actions={<button type="button">Rate</button>} />
      </TooltipProvider>,
    );
    const copy = screen.getByRole("button", { name: "common.markdown.copyResponseMarkdown" });
    expect(copy.parentElement).toBe(screen.getByRole("button", { name: "Rate" }).parentElement);
  });
});

const model: ModelCatalogEntry = {
  id: "model-1",
  displayName: "Model 1",
  supportsImageInput: false,
  supportsAudioInput: false,
  supportsVideoInput: false,
  supportsPdfInput: false,
  supportsThinking: false,
  thinkingMode: "unsupported",
  reasoningOptions: [],
};

function blockedComposer(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    prompt: "",
    onPromptChange: vi.fn(),
    onSend: vi.fn(),
    onCancel: vi.fn(),
    isProcessing: false,
    isBlocked: true,
    blockedNotice: (
      <ComposerBlockedNotice title="No chat model" description="Add an API key in Settings." actionLabel="Open Settings" onAction={vi.fn()} />
    ),
    isArchived: false,
    composerImages: [],
    onRemoveImage: vi.fn(),
    onPickImages: vi.fn(),
    onPickFiles: vi.fn(),
    onImageFilesSelected: vi.fn(),
    onPaste: vi.fn(),
    imageInputRef: React.createRef<HTMLInputElement>(),
    fileInputRef: React.createRef<HTMLInputElement>(),
    selectedProviderKey: null,
    selectedModelId: "",
    onSelectProvider: vi.fn(),
    onSelectModel: vi.fn(),
    configuredProviderKeys: [],
    providerConfigs: {},
    selectedModelCapability: model,
    thinkingEnabled: false,
    onThinkingToggle: vi.fn(),
    threadStatus: "ready",
    tokenUsage: { kind: "actual", inputTokens: 4_000, outputTokens: 1_000, contextLimit: 100_000 },
    ...overrides,
  };
}

describe("the composer while chat is unavailable", () => {
  it("states the reason on one line and drops the model picker, send and context meter", () => {
    const onAction = vi.fn();
    renderComposer(
      <TooltipProvider>
        <Composer
          {...blockedComposer({
            blockedNotice: (
              <ComposerBlockedNotice title="No chat model" description="Add an API key in Settings." actionLabel="Open Settings" onAction={onAction} />
            ),
          })}
        />
      </TooltipProvider>,
    );

    const notice = screen.getByRole("status");
    expect(notice.querySelectorAll("p")).toHaveLength(1);
    // The explanation stays available to screen readers and on hover.
    expect(screen.getByText("Add an API key in Settings.").className).toContain("sr-only");
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onAction).toHaveBeenCalledTimes(1);

    // With nothing to pick or send, the composer is the notice alone.
    expect(screen.queryByRole("button", { name: "common.incidents.sendMessage" })).toBeNull();
    expect(screen.queryByRole("button", { name: /common.contextIndicator.contextWindowAriaLabel/ })).toBeNull();
  });

  it("shows the context meter with its percentage once chat is available", () => {
    renderComposer(
      <TooltipProvider>
        <Composer {...blockedComposer({ isBlocked: false, blockedNotice: undefined, prompt: "Check the disk", selectedProviderKey: "openai", selectedModelId: "model-1" })} />
      </TooltipProvider>,
    );

    const meter = screen.getByRole("button", { name: /common.contextIndicator.contextWindowAriaLabel/ });
    expect(meter.textContent).toBe("5%");
    const send = screen.getByRole("button", { name: "common.incidents.sendMessage" }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    expect(send.getAttribute("aria-description")).toBeNull();
  });
});
