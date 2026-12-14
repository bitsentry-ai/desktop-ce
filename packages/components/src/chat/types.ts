import type { JsonInputObject } from '../json.types'
/**
 * Shared types for the chat surface.
 * Extracted from packages/components/src/investigation/Incidents.tsx
 */

import type { SandboxTokenBudgetMetadata } from "@bitsentry-ce/core/features/agent-runtime";
import { z } from "zod";

export const agentSessionStateSchema = z.enum([
  "IDLE",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

export type AgentSessionState =
  z.infer<typeof agentSessionStateSchema>;
export const agentActivityPhaseSchema = z.enum([
  "asking_model",
  "running_runbook",
  "waiting_for_summary",
]);

export type AgentActivityPhase =
  z.infer<typeof agentActivityPhaseSchema>;

export type DesktopIpcError = {
  code?: string;
  message?: string;
};
export const threadStatusSchema = z.enum([
  "idle",
  "blocked_no_runbook",
  "ready",
  "streaming",
  "completed",
  "failed",
  "cancelled",
]);

export type ThreadStatus =
  z.infer<typeof threadStatusSchema>;

export type ToolCallCard = {
  toolCallId: string;
  toolName: string;
  state: "running" | "done" | "failed";
  /** When the tool started and ended; places the call among the turn's text. */
  startedAt?: string;
  completedAt?: string;
  error?: string;
  input?: JsonInputObject;
  output?: string;
  modelContext?: string;
  /** Latest progress line of a running tool, such as checked and remaining counts. */
  progress?: string;
}

export interface StreamDeltaRecord {
  timestamp: string;
  text: string;
  kind?: "text" | "command_output";
}

export interface AgentThreadTokenUsage {
  kind?: "estimate" | "actual";
  observedAt?: string;
  inputTokens: number;
  outputTokens: number;
  contextTokens?: number;
  contextLimit?: number;
  sandboxTokenBudget?: SandboxTokenBudgetMetadata;
}

export type AgentErrorCode = "NO_LLM_PROVIDER_CONFIGURED";

/**
 * A single agent loop iteration.
 * Each thinking_start creates a new iteration.
 */
export type AgentIteration = {
  id: string;
  startedAt: string;
  completedAt?: string;
  text: string;
  /** Set once a command_output delta streamed into this iteration. */
  hasCommandOutput?: true;
  /** When the iteration's first text streamed in; the timeline places the text there among its tool calls. */
  textStartedAt?: string;
  /**
   * Set when a coding agent wrote this text after a tool call inside the same model call. Its text continues the
   * previous iteration's reply, so the timeline can fold the earlier text into the work log like T3 Code.
   */
  followsToolCall?: true;
  toolCallIds: string[];
  status: "thinking" | "streaming" | "done" | "error";
}

export type ChatMessage =
  | {
      id?: string;
      kind: "user";
      text: string;
      attachments?: ComposerAttachment[];
    }
  | {
      id?: string;
      kind: "agent";
      iterations: AgentIteration[];
      activeIterationId: string | null;
      toolCalls: ToolCallCard[];
      finalText: string | null;
      status: "thinking" | "streaming" | "done" | "error" | "cancelled";
      activity?: AgentActivityPhase;
      errorMsg?: string;
      errorCode?: AgentErrorCode;
    };

/** A follow-up waiting for the running turn to finish. */
export interface AgentQueuedMessage {
  id: string;
  text: string;
  attachments?: ComposerAttachment[];
  queuedAt: string;
  /** Waiting to join the running turn as a steer rather than to run after it. */
  steer?: boolean;
}

export interface AgentThreadSnapshot {
  sessionId: string;
  startedAt: string;
  runtimeState: AgentSessionState;
  threadState: AgentSessionState;
  currentToolCallId: string | null;
  messages: ChatMessage[];
  tokenUsage?: AgentThreadTokenUsage;
  /** Follow-ups that run one at a time once the current turn ends. */
  queuedMessages?: AgentQueuedMessage[];
  /** True after a stop, timeout or failure: queued follow-ups wait for an explicit resume. */
  queueHeld?: boolean;
  /** True while the running turn can take a steer: a message added before its next model call. */
  canSteer?: boolean;
}

/** agent.getSnapshot reply: `sequence` is that of the last payload sent for the session. */
export type AgentSnapshotReply = AgentThreadSnapshot & { sequence: number };

/**
 * Payloads on the "bitsentry:agent:event" channel. Structural events carry the
 * full snapshot; coalesced streaming updates (every 50 ms at most) carry only
 * the last agent message, the one deltas touch. `sequence` increases with
 * every payload of a session, so the renderer can drop stale ones.
 */
export type AgentEventPayload<TEvent = unknown, TSnapshot = AgentThreadSnapshot> =
  | { sessionId: string; kind: "snapshot"; sequence: number; event: TEvent; snapshot?: TSnapshot }
  | AgentMessageUpdatePayload;

export interface AgentMessageUpdatePayload {
  sessionId: string;
  kind: "message";
  sequence: number;
  messageCount: number;
  messageIndex: number;
  message: ChatMessage;
  threadState: AgentSessionState;
  runtimeState: AgentSessionState;
  tokenUsage?: AgentThreadTokenUsage;
  currentToolCallId: string | null;
}

export interface SavedProviderConfig {
  hasApiKey: boolean;
  apiKey?: string;
  baseUrl: string;
  model: string;
  availableModels: string[];
  isSelectable: boolean;
  isPrimary: boolean;
}

export type ComposerImageAttachment = {
  id: string;
  type: "image";
  name: string;
  mimeType: string;
  sizeBytes: number;
  dataUrl: string;
}

export type ComposerCsvAttachment = {
  id: string;
  type: "csv";
  name: string;
  mimeType: "text/csv";
  sizeBytes: number;
  text: string;
  rowCount: number;
  totalRowCount: number;
}
export const composerTextAttachmentMimeTypeSchema = z.enum([
  "text/plain",
  "text/yaml",
  "text/x-yaml",
  "application/yaml",
  "application/x-yaml",
  "text/markdown",
  "text/x-markdown",
  "application/json",
]);

export type ComposerTextAttachmentMimeType =
  z.infer<typeof composerTextAttachmentMimeTypeSchema>;

export type ComposerTextAttachment = {
  id: string;
  type: "text";
  name: string;
  mimeType: ComposerTextAttachmentMimeType;
  sizeBytes: number;
  text: string;
}

export type ComposerAttachment =
  | ComposerImageAttachment
  | ComposerCsvAttachment
  | ComposerTextAttachment;
export const accessLevelSchema = z.enum([
  "auto-accept-edits",
  "full-access",
]);

// ---------------------------------------------------------------------------
// Access Level
// ---------------------------------------------------------------------------

/**
 * Controls how much autonomy the agent has when executing tool calls.
 *
 * - auto-accept-edits:  Allow bounded analysis/file tools, block shell execution.
 * - full-access:        Allow unrestricted tool execution including shell and HTTP.
 */
export type AccessLevel = z.infer<typeof accessLevelSchema>
export const interactionModeSchema = z.enum([
  "default",
  "plan",
]);
export const DEFAULT_ACCESS_LEVEL: AccessLevel = 'auto-accept-edits'

export const ACCESS_LEVEL_LABELS: Record<AccessLevel, string> = {
  'auto-accept-edits': 'common.accessSelector.safeTools',
  'full-access': 'common.accessSelector.allTools',
}

export const ACCESS_LEVEL_DESCRIPTIONS: Record<AccessLevel, string> = {
  'auto-accept-edits': 'common.accessSelector.allowsAnalysisToolsBlocksShell',
  'full-access': 'common.accessSelector.allowsCommandExecutionAndAll',
}

// ---------------------------------------------------------------------------
// Interaction Mode
// ---------------------------------------------------------------------------

/**
 * Controls whether the agent operates in standard mode or planning mode.
 *
 * - default: Normal assistant behavior (Build/Chat mode in T3Code)
 * - plan:    Structured planning before execution (Plan mode in T3Code)
 */
export type InteractionMode = z.infer<typeof interactionModeSchema>
export const DEFAULT_INTERACTION_MODE: InteractionMode = 'default'

export const INTERACTION_MODE_LABELS: Record<InteractionMode, string> = {
  default: 'common.modeToggle.build',
  plan: 'common.modeToggle.plan',
}

// ---------------------------------------------------------------------------
// Option Descriptors — re-exported from modelCatalog to avoid duplication
// ---------------------------------------------------------------------------

export type {
  ComposerSelectChoice as SelectOptionChoice,
  ComposerSelectOption as SelectOptionDescriptor,
  ComposerBooleanOption as BooleanOptionDescriptor,
  ComposerOptionDescriptor as OptionDescriptor,
} from '@bitsentry-ce/core/features/llm/modelCatalog'

// ---------------------------------------------------------------------------
// Well-known option IDs
// ---------------------------------------------------------------------------

/**
 * Standard option IDs used across the codebase. These match the IDs used in
 * model-catalog.json composerOptions and are checked by the toolbar to decide
 * which controls to render.
 */
export const OPTION_IDS = {
  /** Reasoning effort level (select: low/medium/high/xhigh/max/ultrathink) */
  EFFORT: 'effort',
  /** Context window size (select: 200k/1M) */
  CONTEXT_WINDOW: 'contextWindow',
  /** Simple thinking toggle for models without granular effort (boolean) */
  THINKING: 'thinking',
  /** Fast mode for models that support it (boolean) */
  FAST_MODE: 'fastMode',
} as const
