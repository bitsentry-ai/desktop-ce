import { describe, expect, it } from "vitest";
import { deriveTurnTimeline } from "@bitsentry-ce/components/chat/turnTimelineRows";
import { createAgentThreadSnapshot, reduceAgentThreadSnapshot, type RuntimeProjectionEvent } from "@bitsentry-ce/components/chat/runtimeProjection";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";

type AgentMessage = Extract<ChatMessage, { kind: "agent" }>;

const at = (second: number) => `2026-10-19T10:00:${String(second).padStart(2, "0")}.000Z`;

const listRunbooksCall: RuntimeProjectionEvent[] = [
  { type: "tool_start", timestamp: at(2), toolName: "list_runbooks", toolCallId: "t1", input: {} },
  { type: "tool_end", timestamp: at(3), toolCallId: "t1", state: "COMPLETED", output: "[]" },
];

/** Replays a coding agent CLI turn: text, a host tool call, more text, all inside one model call. */
function replayCodingAgentTurn(finalResponse: string, toolEvents: RuntimeProjectionEvent[] = listRunbooksCall): AgentMessage {
  const events: RuntimeProjectionEvent[] = [
    { type: "thinking_start", timestamp: at(0) },
    { type: "assistant_delta", timestamp: at(1), delta: "I'll call the tool now." },
    ...toolEvents,
    { type: "assistant_delta", timestamp: at(4), delta: "\n\nThe tool returned 0 runbooks." },
    { type: "thinking_end", timestamp: at(5) },
    { type: "final", timestamp: at(5), response: finalResponse },
  ];
  const snapshot = events.reduce(
    reduceAgentThreadSnapshot,
    createAgentThreadSnapshot({ sessionId: "s1", startedAt: at(0), runtimeState: "RUNNING", prompt: "How many runbooks exist?" }),
  );
  const message = snapshot.messages.at(-1);
  if (message?.kind !== "agent") throw new Error("expected an agent message");
  return message;
}

function rowTexts(rows: ReturnType<typeof deriveTurnTimeline>["rows"]): string[] {
  return rows.flatMap((row) => (row.kind === "text" ? [row.text.trim()] : [row.kind]));
}

describe("coding agent text around a tool call", () => {
  it("folds the text written before a tool call into the work log, like T3 Code", () => {
    const timeline = deriveTurnTimeline(replayCodingAgentTurn("I'll call the tool now.\n\nThe tool returned 0 runbooks."));

    expect(rowTexts(timeline.rows)).toEqual(["The tool returned 0 runbooks."]);
    expect(rowTexts(timeline.foldedRows)).toEqual(["I'll call the tool now.", "tool"]);
  });

  it("shows the text before and after the tool call in order while the turn runs", () => {
    const message = replayCodingAgentTurn("I'll call the tool now.\n\nThe tool returned 0 runbooks.");

    expect(rowTexts(deriveTurnTimeline({ ...message, status: "streaming" }).rows)).toEqual([
      "I'll call the tool now.",
      "tool",
      "The tool returned 0 runbooks.",
    ]);
  });

  it("keeps a final response that differs from the streamed text as the answer", () => {
    const timeline = deriveTurnTimeline(replayCodingAgentTurn("There are no runbooks yet."));

    expect(rowTexts(timeline.rows)).toEqual(["There are no runbooks yet."]);
  });

  it("shows the answer once after a runbook streams its output", () => {
    const message = replayCodingAgentTurn("I'll call the tool now.\n\nThe tool returned 0 runbooks.", [
      { type: "tool_start", timestamp: at(2), toolName: "execute_runbook", toolCallId: "t1", input: {} },
      { type: "assistant_delta", timestamp: at(2), delta: "nginx: ok", kind: "command_output" },
      { type: "tool_end", timestamp: at(3), toolCallId: "t1", state: "COMPLETED", output: "nginx: ok" },
    ]);

    expect(message.finalText).toBe("The tool returned 0 runbooks.");
    expect(rowTexts(deriveTurnTimeline(message).rows)).toEqual(["The tool returned 0 runbooks."]);
  });
});
