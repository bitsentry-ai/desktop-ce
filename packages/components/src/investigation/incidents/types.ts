import type { JsonObject } from '../../json.types'
import type { ModelCatalogProviderKey } from "@bitsentry-ce/core/features/llm/modelCatalog";
import type {
  AccessLevel,
  AgentSessionState,
  ChatMessage,
  ComposerAttachment,
  InteractionMode,
} from "../../chat/types";
import type { AgentLlmSelection, AgentMessageDelivery } from "../../services/contracts";

// ─── Types ────────────────────────────────────────────────────────────────────

export type DesktopIpcError = {
  code?: string;
  message?: string;
};

export interface IncidentThread {
  id: string;
  title: string;
  createdAt: string;
  prompt: string;
  state: AgentSessionState;
  sessionId?: string;
  archived?: boolean;
  /** Set when archived in this session, so a later save sends the same time. */
  archivedAt?: string;
  lastMessagePreview?: string | null;
}

export type IncidentAgentRequestBase = {
  text: string;
  /** For a message sent while the agent runs: queue it after the turn, or steer the turn. */
  delivery?: AgentMessageDelivery;
  sessionId: string | null;
  attachments: ComposerAttachment[];
  llm: AgentLlmSelection;
  incidentThreadId: string;
  accessLevel?: AccessLevel;
  interactionMode?: InteractionMode;
  traitValues?: Record<string, boolean | string>;
};

export type ProviderLockEntry = {
  providerKey: ModelCatalogProviderKey;
  modelId: string;
  accessLevel?: AccessLevel;
};

export type UnknownRecord = JsonObject;

/** Normalized messages for a session plus the raw JSON they were built from. */
export interface SessionMessagesCache {
  messages: ChatMessage[];
  json: string[];
}
