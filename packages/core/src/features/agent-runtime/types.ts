/**
 * Agent Runtime Types
 *
 * Main-process agentic tool execution with structured tool calling.
 * All tool execution happens in main process only - renderer never executes directly.
 */
import { runbookActionTypeSchema } from "../runbooks/runbooks.schemas";
import type { JsonInputObject } from "../../shared/json";
import { z } from "zod";

/** Agent session state tracked in-memory (no persisted secrets). */
export const agentSessionStateSchema = z.enum([
  "IDLE",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);
export type AgentSessionState = z.infer<typeof agentSessionStateSchema>
export const agentActivityPhaseSchema = z.enum([
  "asking_model",
  "running_runbook",
  "waiting_for_summary",
]);

/** The visible activity currently owning the incident-chat turn. */
export type AgentActivityPhase = z.infer<typeof agentActivityPhaseSchema>

/**
 * Tool execution lifecycle state.
 */
type ToolExecutionState = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED'

/**
 * Agent event types streamed to renderer.
 */
type AgentEventType =
  | 'assistant_delta'  // Streaming assistant response chunks
  | 'token_usage'      // Live token/context usage update
  | 'thinking_start'   // AI started reasoning (before LLM call)
  | 'thinking_delta'   // Streaming thinking content
  | 'thinking_end'     // AI finished reasoning
  | 'activity'         // Visible incident-chat activity changed
  | 'tool_start'       // Tool execution started
  | 'tool_update'      // Tool output update (streaming)
  | 'tool_end'         // Tool execution ended (success or failure)
  | 'final'            // Final assistant response complete
  | 'cancelled'        // Session cancelled by user or timeout
  | 'error'            // Agent-level error
  | 'queue_updated'    // Queued follow-ups, the queue hold or steerability changed

export const NO_LLM_PROVIDER_CONFIGURED_MESSAGE =
  'No LLM provider configured. Please configure a provider in Settings.'

/** What a person reads when an AI provider refuses or fails a request. The provider's own reply only goes to the log. */
export const AI_PROVIDER_FAILED =
  'The AI provider refused or could not complete this request. Try again. If it still fails, check the provider in Settings, including its sign-in or API key, model and spending limit.'

/** Shown below an answer whose text stops before its end. */
export const ANSWER_CUT_MESSAGE = 'This answer was cut off before the end. Ask the agent to continue.'

/** Shown when a shell command for Windows has a line break. */
export const WINDOWS_ONE_LINE_COMMAND_MESSAGE =
  'Nothing ran, because this command has more than one line. On Windows, cmd.exe runs only the first line. Join the commands with && on one line, or give each one its own step.'

/**
 * Base agent event structure.
 */
export interface AgentEvent {
  type: AgentEventType
  timestamp: string
}

/**
 * Streaming assistant delta (text chunks).
 */
interface AssistantDeltaEvent extends AgentEvent {
  type: 'assistant_delta'
  delta: string
  kind?: 'text' | 'command_output'
}

export interface SandboxTokenBudgetMetadata {
  estimatedTokens: number
  estimatedRequestTokens: number
  estimatedTotalTokens: number
  limit: number
  inputLimit: number
  outputBudget: number
  toolReserve: number
  safetyMargin: number
  reserves: {
    outputBudget: number
    toolReserve: number
    safetyMargin: number
  }
  decision: 'sent' | 'compacted' | 'rejected'
  reason: string
  providerOutputCeiling?: number
  costThreshold?: number
  accountRequestCeiling?: number
  compacted: boolean
  droppedMessageCount: number
  droppedToolCallReferences: Array<{
    id: string
    name: string
  }>
}

interface TokenUsageEvent extends AgentEvent {
  type: 'token_usage'
  tokenUsage: AgentThreadTokenUsage
}

/**
 * AI started reasoning (before LLM call).
 */
interface ThinkingStartEvent extends AgentEvent {
  type: 'thinking_start'
}

/**
 * Streaming thinking content (optional detailed reasoning).
 */
interface ThinkingDeltaEvent extends AgentEvent {
  type: 'thinking_delta'
  delta: string
}

/**
 * AI finished reasoning.
 */
interface ThinkingEndEvent extends AgentEvent {
  type: 'thinking_end'
}

interface AgentActivityEvent extends AgentEvent {
  type: 'activity'
  phase: AgentActivityPhase | null
}

type AgentChatImageAttachment = {
  id: string
  type: 'image'
  name: string
  mimeType: string
  sizeBytes: number
  dataUrl: string
}

type AgentChatCsvAttachment = {
  id: string
  type: 'csv'
  name: string
  mimeType: 'text/csv'
  sizeBytes: number
  text: string
  rowCount: number
  totalRowCount: number
}

type AgentChatTextAttachmentMimeType =
  | 'text/plain'
  | 'text/yaml'
  | 'text/x-yaml'
  | 'application/yaml'
  | 'application/x-yaml'
  | 'text/markdown'
  | 'text/x-markdown'
  | 'application/json'

type AgentChatTextAttachment = {
  id: string
  type: 'text'
  name: string
  mimeType: AgentChatTextAttachmentMimeType
  sizeBytes: number
  text: string
}

export type AgentChatAttachment =
  | AgentChatImageAttachment
  | AgentChatCsvAttachment
  | AgentChatTextAttachment
export const agentProviderKeySchema = z.enum([
  "groq",
  "kilocode",
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "claude_code",
  "codex",
  "opencode",
  "antigravity",
]);

export type AgentProviderKey = z.infer<typeof agentProviderKeySchema>

export interface AgentLlmSelection {
  providerKey?: AgentProviderKey
  model?: string
  thinkingEnabled?: boolean
}

export type ToolCallCard = {
  toolCallId: string
  toolName: string
  state: 'running' | 'done' | 'failed'
  startedAt?: string
  completedAt?: string
  error?: string
  input?: JsonInputObject
  output?: string
  modelContext?: string
}

export interface AgentThreadTokenUsage {
  kind?: 'estimate' | 'actual'
  observedAt?: string
  inputTokens: number
  outputTokens: number
  contextTokens?: number
  contextLimit?: number
  sandboxTokenBudget?: SandboxTokenBudgetMetadata
}

export type AgentIteration = {
  id: string
  startedAt: string
  completedAt?: string
  text: string
  hasCommandOutput?: true
  toolCallIds: string[]
  status: 'thinking' | 'streaming' | 'done' | 'error'
}

export type ChatMessage =
  | {
      id?: string
      kind: 'user'
      text: string
      sentBy?: string
      attachments?: AgentChatAttachment[]
    }
  | {
      id?: string
      kind: 'agent'
      iterations: AgentIteration[]
      activeIterationId: string | null
      toolCalls: ToolCallCard[]
      finalText: string | null
      status: 'thinking' | 'streaming' | 'done' | 'error' | 'cancelled'
      activity?: AgentActivityPhase
      errorMsg?: string
    }

/**
 * A follow-up waiting for the running turn to finish.
 */
export interface AgentQueuedMessage {
  id: string
  text: string
  attachments?: AgentChatAttachment[]
  queuedAt: string
  /** Waiting to join the running turn as a steer rather than to run after it. */
  steer?: boolean
  sentBy?: string
}

export interface AgentThreadSnapshot {
  sessionId: string
  startedAt: string
  runtimeState: AgentSessionState
  threadState: AgentSessionState
  currentToolCallId: string | null
  messages: ChatMessage[]
  tokenUsage?: AgentThreadTokenUsage
  /** Follow-ups that run one at a time once the current turn ends. */
  queuedMessages?: AgentQueuedMessage[]
  /** True after a stop, timeout or failure: queued follow-ups wait for an explicit resume. */
  queueHeld?: boolean
  /** True while the running turn can take a steer: a message added before its next model call. */
  canSteer?: boolean
}

/**
 * Tool execution started.
 */
interface ToolStartEvent extends AgentEvent {
  type: 'tool_start'
  toolName: string
  toolCallId: string
  input: JsonInputObject
}

/**
 * Tool output update (for streaming tools).
 */
interface ToolUpdateEvent extends AgentEvent {
  type: 'tool_update'
  toolCallId: string
  chunk: string
  truncationWarning?: boolean  // Set if output was truncated for context safety
}

/**
 * Tool execution ended.
 */
interface ToolEndEvent extends AgentEvent {
  type: 'tool_end'
  toolCallId: string
  state: ToolExecutionState
  output?: string              // Truncated if large
  modelContext?: string        // Exact tool message appended back to the LLM
  artifactId?: string          // Reference to full output if truncated
  error?: string               // Error message if failed
}

/**
 * Final assistant response (complete).
 */
interface FinalEvent extends AgentEvent {
  type: 'final'
  response: string
  error?: string
  llm?: AgentLlmSelection
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    contextTokens?: number
    contextLimit?: number
  }
}

/**
 * Session cancelled by user or timeout.
 */
interface CancelledEvent extends AgentEvent {
  type: 'cancelled'
  message: string
}

/**
 * Agent-level error.
 */
interface AgentErrorEvent extends AgentEvent {
  type: 'error'
  message: string
  level?: 'error' | 'warning'
}

/**
 * The queue, the hold or whether the turn can be steered changed.
 */
export interface QueueUpdatedEvent extends AgentEvent {
  type: 'queue_updated'
}

/**
 * Union type of all agent events.
 */
export type AgentEventData =
  | AssistantDeltaEvent
  | TokenUsageEvent
  | ThinkingStartEvent
  | ThinkingDeltaEvent
  | ThinkingEndEvent
  | AgentActivityEvent
  | ToolStartEvent
  | ToolUpdateEvent
  | ToolEndEvent
  | FinalEvent
  | CancelledEvent
  | AgentErrorEvent
  | QueueUpdatedEvent

/**
 * Agent start request.
 */
export interface AgentStartInput {
  prompt: string
  /** The other app that wrote the prompt, by the name of its key. Such text never counts as typed by the engineer. */
  sentBy?: string
  timeoutMs?: number  // Default: 300000 (5 minutes) for thinking models
  attachments?: AgentChatAttachment[]
  llm?: AgentLlmSelection
  accessLevel?: 'auto-accept-edits' | 'full-access'
  traitValues?: Record<string, string | boolean>
  runbookContext?: RunbookContext  // Optional: Active runbook for contextualized responses
  runbookId?: string // Resolved by the desktop gateway before the agent starts
  runbookRevisionNumber?: number
  incidentThreadId?: string
}
export const agentMessageDeliverySchema = z.enum([
  "queue",
  "steer",
]);

/**
 * Agent send request (continue conversation).
 */
/**
 * How a message sent while a turn runs is delivered. A queued message runs after the turn; a steer joins the
 * running turn before its next model call, and is queued instead when the turn cannot take one.
 */
export type AgentMessageDelivery = z.infer<typeof agentMessageDeliverySchema>

export interface AgentSendInput {
  message: string
  /** The other app that wrote the message, by the name of its key. Such text never counts as typed by the engineer. */
  sentBy?: string
  sessionId?: string  // Optional: continue existing session
  delivery?: AgentMessageDelivery
  attachments?: AgentChatAttachment[]
  llm?: AgentLlmSelection
  accessLevel?: 'auto-accept-edits' | 'full-access'
  traitValues?: Record<string, string | boolean>
  runbookContext?: RunbookContext  // Optional: runbook for session recovery
  runbookId?: string // Resolved by the desktop gateway before the agent continues
  runbookRevisionNumber?: number
  incidentThreadId?: string
}

/**
 * A change to a session's queued follow-ups. `steer` moves a queued message into the running turn; `resume` releases
 * a held queue.
 */
export type AgentQueueUpdateInput =
  | { sessionId: string; action: 'edit'; messageId: string; message: string; attachments?: AgentChatAttachment[] }
  | { sessionId: string; action: 'remove'; messageId: string }
  | { sessionId: string; action: 'reorder'; messageId: string; beforeMessageId: string | null }
  | { sessionId: string; action: 'steer'; messageId: string }
  | { sessionId: string; action: 'resume' }

/**
 * Agent session snapshot.
 */
export interface AgentSessionStatus {
  sessionId: string
  state: AgentSessionState
  startedAt: string
  currentToolCallId: string | null
}

/**
 * Tool definition registry.
 */
export interface ToolDefinition<TInput = unknown> {
  name: string
  description: string
  inputSchema: {
    parse: (input: unknown) => TInput
    safeParse: (input: unknown) => { success: true; data: TInput } | { success: false; error: Error }
  }
  execute: (input: TInput, context: ToolContext) => Promise<ToolResult>
}

/**
 * Tool execution context (passed to each tool).
 */
export interface ToolContext {
  sessionId: string
  toolCallId: string
  signal: AbortSignal
  onChunk: (chunk: string, stream?: 'stdout' | 'stderr') => void  // For streaming output
}

/**
 * Tool execution result.
 */
export interface ToolResult {
  output?: string
  artifactId?: string  // Reference to stored full output if too large
  error?: string
  exitCode?: number
  outputTruncated?: boolean
  errorTruncated?: boolean
  maxOutputBytes?: number
}
/**
 * Runbook action types (mirrors renderer RunbookAction).
 */
export type RunbookActionType =
  z.infer<typeof runbookActionTypeSchema>

/**
 * Runbook action (mirrors renderer RunbookAction).
 */
export interface RunbookAction {
  id: string
  type: RunbookActionType
  title: string
  command?: string
  prompt?: string
  llmProviderKey?: string
  llmModel?: string
  url?: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  query?: string
  body?: string
  connectorId?: string
  connectorActionId?: string
  connectorInput?: string
  sourceId?: string
  parameters?: Array<{
    id: string
    key: string
    label?: string
    description?: string
    defaultValue?: string
    required?: boolean
  }>
}

/**
 * Runbook context for system prompt generation.
 */
export interface RunbookContext {
  id: string
  title: string
  description: string
  actions: RunbookAction[]
}

/**
 * Allowlisted journalctl priorities.
 */
type JournalctlPriority = 'emerg' | 'alert' | 'crit' | 'err' | 'warning' | 'notice' | 'info' | 'debug'

/**
 * SSH journal query tool input (strictly typed).
 */
export interface SshJournalQueryInput {
  host: string
  username: string
  port?: number
  since: string
  until?: string
  cursor?: string
  units?: string[]   // e.g., ['nginx.service', 'ssh.service']
  priorities?: JournalctlPriority[]
  limit?: number     // Max lines (default: 1000)
  follow?: boolean   // Follow mode (-f)
}

/**
 * Command builder result (shared between manual UI and tool path).
 */
export interface SshJournalctlCommand {
  args: string[]
  display: string    // Safe-for-display command string
}

/**
 * Error classification from stderr (shared between manual UI and tool path).
 */
export interface ErrorClassification {
  message: string
  level: 'error' | 'warning'
}
