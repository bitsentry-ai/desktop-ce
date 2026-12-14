import type { JsonInputObject } from '../json.types'
import type {
  AgentIteration,
  AgentErrorCode,
  AgentActivityPhase,
  AgentSessionState,
  AgentThreadSnapshot,
  AgentThreadTokenUsage,
  ChatMessage,
  ComposerAttachment,
} from "./types";

export type RuntimeProjectionEvent =
  | {
      type: "assistant_delta";
      timestamp: string;
      delta: string;
      kind?: "text" | "command_output";
    }
  | {
      type: "token_usage";
      timestamp: string;
      tokenUsage: AgentThreadTokenUsage;
    }
  | { type: "thinking_start"; timestamp: string }
  | { type: "thinking_delta"; timestamp: string; delta: string }
  | { type: "thinking_end"; timestamp: string }
  | { type: "activity"; timestamp: string; phase: AgentActivityPhase | null }
  | {
      type: "tool_start";
      timestamp: string;
      toolName: string;
      toolCallId: string;
      input: JsonInputObject;
    }
  | {
      type: "tool_update";
      timestamp: string;
      toolCallId: string;
      chunk: string;
      truncationWarning?: boolean;
    }
  | {
      type: "tool_end";
      timestamp: string;
      toolCallId: string;
      state: string;
      output?: string;
      modelContext?: string;
      artifactId?: string;
      error?: string;
    }
  | {
      type: "final";
      timestamp: string;
      response: string;
      tokenUsage?: AgentThreadTokenUsage;
    }
  | { type: "cancelled"; timestamp: string; message: string }
  | { type: "queue_updated"; timestamp: string }
  | {
      type: "error";
      timestamp: string;
      message: string;
      code?: AgentErrorCode;
      level?: "error" | "warning";
    };

function createAgentMessage(): Extract<ChatMessage, { kind: "agent" }> {
  return {
    id: crypto.randomUUID(),
    kind: "agent",
    iterations: [],
    activeIterationId: null,
    toolCalls: [],
    finalText: null,
    status: "thinking",
  };
}

function createIteration(timestamp: string): AgentIteration {
  return {
    id: crypto.randomUUID(),
    startedAt: timestamp,
    text: "",
    toolCallIds: [],
    status: "thinking",
  };
}

/**
 * A coding agent CLI runs its tools inside one model call, so the text it writes after a tool call would land in the
 * same iteration as the text before it. Opening a new iteration for that text, and for runbook output streamed between
 * them, lets the timeline fold the earlier text with the tool calls and keep only the last text as the answer.
 */
function startIterationForTextAfterToolCall(
  message: Extract<ChatMessage, { kind: "agent" }>,
  event: Extract<RuntimeProjectionEvent, { type: "assistant_delta" }>,
): Extract<ChatMessage, { kind: "agent" }> {
  const active = message.iterations.find((iteration) => iteration.id === message.activeIterationId);
  if (active?.textStartedAt === undefined || active.text.trim().length === 0) return message;
  if (active.hasCommandOutput === true) {
    if (event.kind === "command_output") return message;
  } else {
    if (active.toolCallIds.length === 0) return message;
    const textStartedMs = Date.parse(active.textStartedAt);
    const toolCallAfterText = active.toolCallIds.some((toolCallId) => {
      const startedAt = message.toolCalls.find((toolCall) => toolCall.toolCallId === toolCallId)?.startedAt;
      return startedAt !== undefined && Date.parse(startedAt) >= textStartedMs;
    });
    if (!toolCallAfterText) return message;
  }
  const next: AgentIteration = { ...createIteration(event.timestamp), followsToolCall: true };
  return {
    ...message,
    activeIterationId: next.id,
    iterations: [
      ...message.iterations.map((iteration) =>
        iteration.id === active.id ? { ...iteration, status: "done" as const, completedAt: iteration.completedAt ?? event.timestamp } : iteration,
      ),
      next,
    ],
  };
}

/** The text a model call streamed: its last iteration and the ones it continues after tool calls, without tool output. */
function streamedModelCallText(iterations: readonly AgentIteration[]): string {
  let start = iterations.length - 1;
  while (start > 0 && iterations[start].followsToolCall === true) start -= 1;
  return iterations
    .slice(Math.max(start, 0))
    .filter((iteration) => iteration.hasCommandOutput !== true)
    .map((iteration) => iteration.text)
    .join("");
}

function appendAgentMessage(
  messages: ChatMessage[],
): Array<ChatMessage> {
  return [...messages, createAgentMessage()];
}

export function findLastAgentMessageIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.kind === "agent") return index;
  }
  return -1;
}

function mapLastAgentMessage(
  messages: ChatMessage[],
  updater: (message: Extract<ChatMessage, { kind: "agent" }>) => ChatMessage,
): Array<ChatMessage> {
  const realIdx = findLastAgentMessageIndex(messages);
  if (realIdx === -1) {
    const seeded = appendAgentMessage(messages);
    return mapLastAgentMessage(seeded, updater);
  }

  const next = [...messages];
  next[realIdx] = updater(next[realIdx] as Extract<ChatMessage, { kind: "agent" }>);
  return next;
}

function ensureActiveIteration(
  message: Extract<ChatMessage, { kind: "agent" }>,
  timestamp: string,
): Extract<ChatMessage, { kind: "agent" }> {
  if (message.activeIterationId !== null && message.activeIterationId.length > 0) {
    return message;
  }

  const iteration = createIteration(timestamp);
  return {
    ...message,
    activeIterationId: iteration.id,
    iterations: [...message.iterations, iteration],
  };
}

function pushUniqueToolCallId(
  toolCallIds: string[],
  toolCallId: string,
): string[] {
  if (toolCallIds.includes(toolCallId)) {
    return toolCallIds;
  }

  return [...toolCallIds, toolCallId];
}

function markThreadState(
  snapshot: AgentThreadSnapshot,
  threadState: AgentSessionState,
): AgentThreadSnapshot {
  return {
    ...snapshot,
    threadState,
  };
}

export function createAgentThreadSnapshot(input: {
  sessionId: string;
  startedAt: string;
  runtimeState: AgentSessionState;
  threadState?: AgentSessionState;
  prompt: string;
  attachments?: ComposerAttachment[];
}): AgentThreadSnapshot {
  return {
    sessionId: input.sessionId,
    startedAt: input.startedAt,
    runtimeState: input.runtimeState,
    threadState: input.threadState ?? "RUNNING",
    currentToolCallId: null,
    messages: [
      {
        id: crypto.randomUUID(),
        kind: "user",
        text: input.prompt,
        attachments: input.attachments,
      },
      createAgentMessage(),
    ],
  };
}

export function appendPromptToThreadSnapshot(
  snapshot: AgentThreadSnapshot,
  input: {
    prompt: string;
    attachments?: ComposerAttachment[];
    runtimeState?: AgentSessionState;
  },
): AgentThreadSnapshot {
  return {
    ...snapshot,
    runtimeState: input.runtimeState ?? snapshot.runtimeState,
    threadState: "RUNNING",
    currentToolCallId: null,
    messages: [
      ...snapshot.messages,
      {
        id: crypto.randomUUID(),
        kind: "user",
        text: input.prompt,
        attachments: input.attachments,
      },
      createAgentMessage(),
    ],
  };
}

/**
 * A steer joins the running turn: the agent's work so far closes, the steer shows as the engineer's message, and the
 * rest of the turn streams into a new agent message after it.
 */
export function appendSteerToThreadSnapshot(
  snapshot: AgentThreadSnapshot,
  input: {
    prompt: string;
    attachments?: ComposerAttachment[];
    timestamp: string;
  },
): AgentThreadSnapshot {
  let messages = snapshot.messages;
  const last = messages[messages.length - 1];
  if (last?.kind === "agent") {
    // Work that has not shown anything yet continues after the steer instead
    // of leaving an empty agent message behind.
    if (hasVisibleAgentWork(last)) {
      messages = [...messages.slice(0, -1), closeAgentMessage(last, input.timestamp)];
    } else {
      messages = messages.slice(0, -1);
    }
  }

  return {
    ...snapshot,
    threadState: "RUNNING",
    messages: [
      ...messages,
      {
        id: crypto.randomUUID(),
        kind: "user",
        text: input.prompt,
        attachments: input.attachments,
      },
      createAgentMessage(),
    ],
  };
}

function closeAgentMessage(
  message: Extract<ChatMessage, { kind: "agent" }>,
  timestamp: string,
): Extract<ChatMessage, { kind: "agent" }> {
  return {
    ...message,
    status: "done",
    activity: undefined,
    activeIterationId: null,
    iterations: message.iterations.map((iteration) => {
      if (iteration.status === "done" || iteration.status === "error") {
        return iteration;
      }

      return { ...iteration, status: "done", completedAt: iteration.completedAt ?? timestamp };
    }),
  };
}

function hasVisibleAgentWork(message: Extract<ChatMessage, { kind: "agent" }>): boolean {
  return message.toolCalls.length > 0 || message.iterations.some((iteration) => iteration.text.trim().length > 0);
}

/** A steer the provider accepted just as its turn ended: it shows before that turn's answer. */
export function insertUserMessageBeforeLastAgentMessage(
  snapshot: AgentThreadSnapshot,
  prompt: string,
): AgentThreadSnapshot {
  const index = snapshot.messages.map((message) => message.kind).lastIndexOf("agent");
  const messages = [...snapshot.messages];
  messages.splice(index === -1 ? messages.length : index, 0, { kind: "user", text: prompt });
  return { ...snapshot, messages };
}

export function setAgentThreadRuntimeState(
  snapshot: AgentThreadSnapshot,
  runtimeState: AgentSessionState,
): AgentThreadSnapshot {
  if (snapshot.runtimeState === runtimeState) return snapshot;
  return {
    ...snapshot,
    runtimeState,
  };
}

const INTERRUPTED_TURN_MESSAGE = "Interrupted before the response finished.";

/** A turn that `settleInterruptedAgentTurn` stopped because the app closed, not one the engineer stopped. */
export function isInterruptedAgentTurn(message: ChatMessage | undefined): boolean {
  return message?.kind === "agent" && message.status === "cancelled" && message.errorMsg === INTERRUPTED_TURN_MESSAGE;
}

/** Whether the thread's last agent turn was interrupted by the app closing. */
export function isLastAgentTurnInterrupted(messages: readonly ChatMessage[]): boolean {
  return isInterruptedAgentTurn([...messages].reverse().find((message) => message.kind === "agent"));
}

/**
 * Settles the last agent turn like a cancellation when its session is gone
 * (app restart), so a persisted thinking/streaming turn stops spinning.
 */
export function settleInterruptedAgentTurn(messages: ChatMessage[], timestamp: string): ChatMessage[] {
  const lastAgent = [...messages].reverse().find((message) => message.kind === "agent");
  if (lastAgent?.kind !== "agent" || (lastAgent.status !== "thinking" && lastAgent.status !== "streaming")) {
    return messages;
  }
  const snapshot = { messages } as AgentThreadSnapshot;
  return reduceAgentThreadSnapshot(snapshot, { type: "cancelled", timestamp, message: INTERRUPTED_TURN_MESSAGE }).messages;
}

export function reduceAgentThreadSnapshot(
  snapshot: AgentThreadSnapshot,
  event: RuntimeProjectionEvent,
): AgentThreadSnapshot {
  switch (event.type) {
    case "assistant_delta":
      return {
        ...snapshot,
        threadState: "RUNNING",
        messages: mapLastAgentMessage(snapshot.messages, (message) => {
          const withIteration = startIterationForTextAfterToolCall(ensureActiveIteration(message, event.timestamp), event);
          return {
            ...withIteration,
            status: "streaming",
            iterations: withIteration.iterations.map((iteration) => {
              if (iteration.id !== withIteration.activeIterationId) {
                return iteration;
              }

              return {
                ...iteration,
                text: iteration.text + event.delta,
                status: "streaming",
                ...(event.kind === "command_output" ? { hasCommandOutput: true as const } : {}),
                ...(iteration.textStartedAt === undefined ? { textStartedAt: event.timestamp } : {}),
              };
            }),
          };
        }),
      };

    case "token_usage":
      return {
        ...snapshot,
        tokenUsage: event.tokenUsage,
      };

    case "thinking_start":
      return {
        ...snapshot,
        threadState: "RUNNING",
        messages: mapLastAgentMessage(snapshot.messages, (message) => {
          const iteration = createIteration(event.timestamp);
          return {
            ...message,
            status: "thinking",
            activeIterationId: iteration.id,
            iterations: [...message.iterations, iteration],
          };
        }),
      };

    case "thinking_delta":
      return snapshot;

    case "thinking_end":
      return {
        ...snapshot,
        messages: mapLastAgentMessage(snapshot.messages, (message) => ({
          ...message,
          status: "streaming",
          iterations: message.iterations.map((iteration) => {
            if (iteration.id !== message.activeIterationId) {
              return iteration;
            }

            return {
              ...iteration,
              status: "streaming",
              completedAt: iteration.completedAt ?? event.timestamp,
            };
          }),
        })),
      };

    case "activity": {
      const lastAgent = snapshot.messages[findLastAgentMessageIndex(snapshot.messages)];
      if (lastAgent?.kind === "agent" && lastAgent.activity === (event.phase ?? undefined)) {
        return snapshot;
      }
      return {
        ...snapshot,
        messages: mapLastAgentMessage(snapshot.messages, (message) => ({
          ...message,
          activity: event.phase ?? undefined,
        })),
      };
    }

    case "tool_start":
      return {
        ...snapshot,
        currentToolCallId: event.toolCallId,
        messages: mapLastAgentMessage(snapshot.messages, (message) => {
          const withIteration = ensureActiveIteration(message, event.timestamp);
          const existingToolCall = withIteration.toolCalls.find(
            (toolCall) => toolCall.toolCallId === event.toolCallId,
          );
          let toolCalls = [
            ...withIteration.toolCalls,
            {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              state: "running" as const,
              input: event.input,
              startedAt: event.timestamp,
            },
          ];
          if (existingToolCall !== undefined) {
            toolCalls = withIteration.toolCalls.map((toolCall) => {
              if (toolCall.toolCallId !== event.toolCallId) {
                return toolCall;
              }

              return {
                ...toolCall,
                toolName: event.toolName,
                state: "running",
                input: event.input,
                startedAt: toolCall.startedAt ?? event.timestamp,
              };
            });
          }

          return {
            ...withIteration,
            toolCalls,
            iterations: withIteration.iterations.map((iteration) => {
              if (iteration.id !== withIteration.activeIterationId) {
                return iteration;
              }

              return {
                ...iteration,
                toolCallIds: pushUniqueToolCallId(
                  iteration.toolCallIds,
                  event.toolCallId,
                ),
              };
            }),
          };
        }),
      };

    // Live tool output is not projected; tool_end carries the final output.
    case "tool_update":
      return snapshot;

    case "tool_end": {
      let currentToolCallId = snapshot.currentToolCallId;
      if (snapshot.currentToolCallId === event.toolCallId) {
        currentToolCallId = null;
      }

      return {
        ...snapshot,
        currentToolCallId,
        messages: mapLastAgentMessage(snapshot.messages, (message) => ({
          ...message,
          toolCalls: message.toolCalls.map((toolCall) => {
            if (toolCall.toolCallId !== event.toolCallId) {
              return toolCall;
            }

            let state: "done" | "failed" = "done";
            if (event.state === "FAILED") {
              state = "failed";
            }

            return {
              ...toolCall,
              state,
              output: event.output,
              modelContext: event.modelContext,
              error: event.error,
              completedAt: event.timestamp,
            };
          }),
        })),
      };
    }

    case "final":
      return {
        ...markThreadState(snapshot, "COMPLETED"),
        tokenUsage: event.tokenUsage ?? snapshot.tokenUsage,
        currentToolCallId: null,
        messages: mapLastAgentMessage(snapshot.messages, (message) => {
          const lastIteration = message.iterations[message.iterations.length - 1];
          const finalResponse = event.response.trim();
          let streamedResponse = "";
          if (lastIteration !== undefined) {
            streamedResponse = lastIteration.text.trim();
          }
          const shouldAppendFinalResponse =
            finalResponse.length > 0 && lastIteration?.hasCommandOutput === true;
          const answersAfterToolCall =
            lastIteration?.followsToolCall === true &&
            finalResponse === streamedModelCallText(message.iterations).trim();
          const shouldPreserveStreamedResponse =
            streamedResponse.length > 0 &&
            !shouldAppendFinalResponse &&
            (finalResponse.length === 0 || finalResponse === streamedResponse || answersAfterToolCall);
          let visibleFinalText = answersAfterToolCall ? streamedResponse : finalResponse;
          if (shouldAppendFinalResponse && lastIteration !== undefined) {
            visibleFinalText = [lastIteration.text.trim(), finalResponse]
              .filter((value) => value.length > 0)
              .join("\n\n");
          }

          let finalIterationText: string | undefined;
          if (visibleFinalText.length > 0) {
            finalIterationText = visibleFinalText;
          }
          if (shouldPreserveStreamedResponse && lastIteration !== undefined) {
            finalIterationText = lastIteration.text;
          }

          let finalText = message.finalText;
          if (visibleFinalText.length > 0) {
            finalText = visibleFinalText;
          }

          return {
            ...message,
            finalText,
            status: "done",
            activity: undefined,
            activeIterationId: null,
            iterations: message.iterations.map((iteration, index, all) => {
              if (index !== all.length - 1) {
                return iteration;
              }

              return {
                ...iteration,
                text: finalIterationText ?? iteration.text,
                status: "done",
                completedAt: iteration.completedAt ?? event.timestamp,
              };
            }),
          };
        }),
      };

    case "cancelled":
      return {
        ...markThreadState(snapshot, "CANCELLED"),
        currentToolCallId: null,
        messages: mapLastAgentMessage(snapshot.messages, (message) => ({
          ...message,
          status: "cancelled",
          activity: undefined,
          activeIterationId: null,
          errorMsg: event.message,
          iterations: message.iterations.map((iteration) => {
            if (iteration.id !== message.activeIterationId) {
              return iteration;
            }

            return {
              ...iteration,
              status: "error",
              completedAt: iteration.completedAt ?? event.timestamp,
            };
          }),
          toolCalls: message.toolCalls.map((toolCall) => {
            if (toolCall.state !== "running") {
              return toolCall;
            }

            return { ...toolCall, state: "failed", error: toolCall.error ?? event.message };
          }),
        })),
      };

    case "queue_updated":
      return snapshot;

    case "error":
      return {
        ...markThreadState(snapshot, "FAILED"),
        currentToolCallId: null,
        messages: mapLastAgentMessage(snapshot.messages, (message) => ({
          ...message,
          status: "error",
          activity: undefined,
          errorMsg: event.message,
          errorCode: event.code,
          activeIterationId: null,
          iterations: message.iterations.map((iteration) => {
            if (iteration.id !== message.activeIterationId) {
              return iteration;
            }

            return {
              ...iteration,
              status: "error",
              completedAt: iteration.completedAt ?? event.timestamp,
            };
          }),
          toolCalls: message.toolCalls.map((toolCall) => {
            if (toolCall.state !== "running") {
              return toolCall;
            }

            return { ...toolCall, state: "failed", error: toolCall.error ?? event.message };
          }),
        })),
      };
  }
}
