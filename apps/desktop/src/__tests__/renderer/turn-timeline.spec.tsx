import type { JsonObject } from "@bitsentry-ce/core/shared/json";
// @vitest-environment jsdom

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveTurnTimeline } from "@bitsentry-ce/components/chat/turnTimelineRows";
import { createAgentThreadSnapshot, reduceAgentThreadSnapshot, type RuntimeProjectionEvent } from "@bitsentry-ce/components/chat/runtimeProjection";
import { reconcileMessages } from "@bitsentry-ce/components/investigation/incidents/incidentNormalize";
import { summarizeToolGroup } from "@bitsentry-ce/components/chat/toolPresentation";
import { TurnTimeline } from "@bitsentry-ce/components/chat/TurnTimeline";
import { TurnStopContext } from "@bitsentry-ce/components/chat/turnStop";
import { spyOnTranslation } from "../helpers/spyOnTranslation";

spyOnTranslation((key, values) => values === undefined ? key : `${key}(${Object.values(values).join(",")})`);
import type { ChatMessage, ToolCallCard } from "@bitsentry-ce/components/chat/types";

afterEach(() => {
  cleanup();
});

type AgentMessage = Extract<ChatMessage, { kind: "agent" }>;

const at = (second: number) => `2026-10-19T10:00:${String(second).padStart(2, "0")}.000Z`;

function tool(id: string, name: string, startedAt: number, extra: Partial<ToolCallCard> = {}): ToolCallCard {
  return { toolCallId: id, toolName: name, state: "done", startedAt: at(startedAt), completedAt: at(startedAt + 1), ...extra };
}

function agentMessage(overrides: Partial<AgentMessage>): AgentMessage {
  // A fresh id per message: open disclosures are kept per message id across renders.
  return { id: crypto.randomUUID(), kind: "agent", iterations: [], activeIterationId: null, toolCalls: [], finalText: null, status: "done", ...overrides };
}

const directApiTurn = agentMessage({
  iterations: [
    { id: "i1", startedAt: at(0), completedAt: at(4), text: "Checking the runbooks first.", textStartedAt: at(1), toolCallIds: ["t1", "t2"], status: "done" },
    { id: "i2", startedAt: at(5), completedAt: at(9), text: "nginx is out of workers.", textStartedAt: at(6), toolCallIds: [], status: "done" },
  ],
  toolCalls: [tool("t1", "list_runbooks", 2), tool("t2", "execute_runbook", 3, { input: { runbookTitle: "Check nginx" } })],
  finalText: "nginx is out of workers.",
});

describe("turn timeline", () => {
  it("shows a running turn in the order things happened", () => {
    const timeline = deriveTurnTimeline({ ...directApiTurn, status: "streaming" });

    expect(timeline.foldedRows).toEqual([]);
    expect(timeline.rows.map((row) => row.kind)).toEqual(["text", "tool-group", "text"]);
  });

  it("keeps the order after the incidents page normalizes the turn", () => {
    // A coding agent's answer arrives after its tool calls; without their timing the text would sort first.
    const codingAgentTurn = agentMessage({
      status: "streaming",
      iterations: [{ id: "i1", startedAt: at(0), text: "Found the cause.", toolCallIds: ["t1"], status: "streaming" }],
      toolCalls: [tool("t1", "mcp__bitsentry__ssh_journal_query", 1, { state: "running", progress: "Read 2 of 5 hosts" })],
    });
    const [normalized] = reconcileMessages(undefined, [codingAgentTurn]).messages;
    if (normalized.kind !== "agent") throw new Error("expected an agent message");

    expect(deriveTurnTimeline(normalized).rows.map((row) => row.kind)).toEqual(["tool", "text"]);
    expect(normalized.toolCalls[0].progress).toBe("Read 2 of 5 hosts");
  });

  it("puts a coding agent's tool calls before the answer it streams at the end", () => {
    const timeline = deriveTurnTimeline(agentMessage({
      status: "streaming",
      iterations: [{ id: "i1", startedAt: at(0), text: "Found the cause.", toolCallIds: ["t1"], status: "streaming" }],
      toolCalls: [tool("t1", "mcp__bitsentry__ssh_journal_query", 1, { state: "running" })],
    }));

    expect(timeline.rows.map((row) => row.kind)).toEqual(["tool", "text"]);
  });

  it("folds a finished turn's work behind the answer", () => {
    const timeline = deriveTurnTimeline(directApiTurn);

    expect(timeline.rows).toEqual([expect.objectContaining({ kind: "text", text: "nginx is out of workers." })]);
    expect(timeline.foldedRows.map((row) => row.kind)).toEqual(["text", "tool-group"]);
    expect(timeline.workedMs).toBe(9_000);
  });

  it("keeps a failed turn and a turn without tools unfolded", () => {
    expect(deriveTurnTimeline({ ...directApiTurn, status: "error" }).foldedRows).toEqual([]);
    expect(deriveTurnTimeline(agentMessage({ finalText: "Hello." })).rows).toEqual([
      expect.objectContaining({ kind: "text", text: "Hello." }),
    ]);
  });

  it("summarizes a group by its most frequent kinds", () => {
    const t = (key: string, values?: JsonObject) => `${key}(${Object.values(values ?? {}).join(",")})`;
    const summary = summarizeToolGroup(
      [tool("a", "execute_runbook", 1), tool("b", "mcp__bitsentry__execute_runbook", 2), tool("c", "ssh_journal_query", 3), tool("d", "list_runbooks", 4)],
      t,
    );

    expect(summary).toBe(
      "common.chat.tools.joinMore(common.chat.tools.runbook.group(2),common.chat.tools.logs.group(1),1)",
    );
  });
});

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

describe("TurnTimeline", () => {
  it("opens the fold, then a tool group, then one call's details", () => {
    render(<TurnTimeline msg={directApiTurn} nowMs={Date.parse(at(10))} />);

    expect(screen.getByText("nginx is out of workers.")).toBeTruthy();
    expect(screen.queryByText("Checking the runbooks first.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /common.chat.tools.workedFor/ }));
    expect(screen.getByText("Checking the runbooks first.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /common.chat.tools.joinTwo/ }));
    fireEvent.click(screen.getByText("Check nginx"));
    expect(screen.getByText(/^Runbook title$/i)).toBeTruthy();
    expect(screen.getAllByText("Check nginx").length).toBeGreaterThan(1);
    expect(screen.queryByText(/"runbookTitle"/)).toBeNull();
  });

  it("labels a working turn by its duration until nothing new arrives for half an hour", () => {
    const working = agentMessage({
      status: "streaming",
      iterations: [{ id: "i1", startedAt: at(0), text: "", toolCallIds: ["t1"], status: "streaming" }],
      toolCalls: [tool("t1", "execute_runbook", 1, { state: "running", completedAt: undefined })],
    });
    const stop = vi.fn();
    const minutes = (count: number) => Date.parse(at(1)) + count * 60_000;

    const { rerender } = render(
      <TurnStopContext value={stop}>
        <TurnTimeline msg={working} nowMs={minutes(29)} />
      </TurnStopContext>,
    );
    expect(screen.getByText("common.incidents.workingFor 29m 01s")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "common.incidentDetail.stop" })).toBeNull();

    rerender(
      <TurnStopContext value={stop}>
        <TurnTimeline msg={working} nowMs={minutes(20 * 60 + 58)} />
      </TurnStopContext>,
    );
    expect(screen.getByText("common.incidentDetail.replyStalled")).toBeTruthy();
    expect(screen.getByText(/^common\.incidentDetail\.stalledDetail\(20h 58m,20h 58m\)$/)).toBeTruthy();
    expect(screen.queryByText(/common.incidents.workingFor/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "common.incidentDetail.stop" }));
    expect(stop).toHaveBeenCalledTimes(1);

    // Without a way to stop the session, the panel stands alone.
    rerender(<TurnTimeline msg={working} nowMs={minutes(20 * 60 + 58)} />);
    expect(screen.getByText("common.incidentDetail.replyStalled")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "common.incidentDetail.stop" })).toBeNull();
  });

  it("shows a tool's latest progress only while it runs", () => {
    const progress = "Checked 12 of 40 findings, 28 remaining";
    const turn = (state: ToolCallCard["state"]) => agentMessage({
      status: "streaming",
      iterations: [{ id: "i1", startedAt: at(0), text: "", toolCallIds: ["t1"], status: "streaming" }],
      toolCalls: [tool("t1", "evaluate_remediation", 1, { state, progress })],
    });

    const { rerender } = render(<TurnTimeline msg={turn("running")} nowMs={Date.parse(at(10))} />);
    expect(screen.getByText(progress)).toBeTruthy();

    rerender(<TurnTimeline msg={turn("done")} nowMs={Date.parse(at(10))} />);
    expect(screen.queryByText(progress)).toBeNull();
  });

  it("explains a failed host tool with its sentence and field issues", () => {
    const error = JSON.stringify({
      code: "invalid_input",
      message: "The runbook draft is missing a plugin.",
      issues: [{ path: "operations.0.action.pluginId", message: "Required" }],
    });
    const turn = agentMessage({
      status: "streaming",
      iterations: [{ id: "i1", startedAt: at(0), text: "", toolCallIds: ["t1"], status: "streaming" }],
      toolCalls: [tool("t1", "propose_runbook", 1, { state: "failed", error })],
    });

    render(<TurnTimeline msg={turn} nowMs={Date.parse(at(10))} />);
    fireEvent.click(screen.getByRole("button", { name: /common.chat.tools/ }));

    expect(screen.getByText("The runbook draft is missing a plugin.")).toBeTruthy();
    expect(screen.getByText("operations.0.action.pluginId")).toBeTruthy();
    expect(screen.getByText("Required")).toBeTruthy();
  });
});
