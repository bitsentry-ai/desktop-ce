import IncidentConnectorsRail, {
  ConnectorsRailTriggers,
  useDesktopConnectorPorts,
  useConnectorsRailState,
} from "../IncidentConnectorsRail";
import {
  type ReactNode,
  type ComponentType,
  useMemo,
  useRef,
  useState,
  useCallback,
} from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import type { LegendListRef } from "@legendapp/list/react";
import { hasWaitingAgentIndicator } from "../../chat/ChatBubble";
import { countIncidentArtifacts } from "../IncidentArtifactsRail";
import IncidentArtifactsDrawer from "../IncidentArtifactsDrawer";
import { useIncidentArtifactsData } from "../IncidentArtifactsPanel";
import { useArtifactsDrawerState } from "../artifacts-panel-state";
import {
  MessageSquare,
  SquarePen,
  ArrowDown,
  X,
  History,
  Archive,
  Layers,
  Upload,
} from "lucide-react";
import { cn } from "../../lib/utils";
import { markHiddenCharacters } from "../../lib/mark-hidden-characters";
import { translateAgentError } from "../../lib/translate-agent-error";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../ui/tooltip";
import { useAgentService } from "../../services/hooks";
import { useNow } from "../../hooks/useNow";
import { type ModelCatalogProviderKey } from "@bitsentry-ce/core/features/llm/modelCatalog";
import { useTranslation } from "@bitsentry-ce/i18n";
import type {
  AccessLevel,
  AgentSessionState,
  ChatMessage,
  ComposerAttachment,
  InteractionMode,
  ThreadStatus,
} from "../../chat/types";
import { isLastAgentTurnInterrupted } from "../../chat/runtimeProjection";
import { CustomerReportIntakeChatContext, useCustomerReportIntake } from "../../chat/useCustomerReportIntake";
import {
  EMPTY_SESSION_QUEUE,
  useComposerQueue,
} from "../../chat/useComposerQueue";
import type { AgentMessageDelivery } from "../../services/contracts";
import { CitationRevealContext, CitationSelectionToolbar, type CitationReveal } from "../../chat/CitationControls";
import { revealCitationInList } from "../../chat/citationDom";
import {
  canSendIncidentMessage,
  resolveIncidentTitle,
  sendIncidentAgentMessage,
} from "./incidentAgentRequest";
import { EditableTitle } from "./EditableTitle";
import { PageShell, StatusPill } from "./IncidentChrome";
import { shortRelativeTime } from "../../page/short-relative-time";
import {
  captureIncidentException,
  errorMessage,
  hasManagedDesktopLlmApi,
} from "./incidentDesktopApi";
import {
  getIncidentPreviewFromMessages,
  normalizeIncidentPreview,
  selectIncidentTokenUsage,
} from "./incidentNormalize";
import {
  saveProviderLock,
} from "./incidentStorage";
import { IncidentComposer } from "./IncidentComposer";
import { hasRunbookRunApproval, RunbookRunApproval } from "./RunbookRunApproval";
import { hasMcpToolApproval, McpToolApproval } from "./McpToolApproval";
import { ComposerBlockedNotice } from "../../chat/ComposerBlockedNotice";
import { ResponseStalledBadge } from "../../chat/ResponseStalledBadge";
import { stopThread, TurnStopContext, useIsStopping } from "../../chat/turnStop";
import { addIncidentCitation, readComposedDraft, useIncidentDraftStore } from "./incidentDraftStore";
import { loadDesktopIncidentList } from "./incidentListPersistence";
import { useIncidentListStore } from "./incidentListStore";
import { IncidentMessageList, RunbookDraftsContext, type IncidentMessageListProps } from "./IncidentMessageList";
import { requireIncidentSessions, useIncidentSessionStore } from "./useIncidentAgentEvents";
import { useIncidentComposerAttachments } from "./useIncidentComposerAttachments";
import { useIncidentPersistence } from "./useIncidentPersistence";
import { useIncidentProviderSelection } from "./useIncidentProviderSelection";
import { Button } from "../../ui/button";
import { EmptyState } from "../../ui/empty-state";
import { FetchErrorState } from "../../runbook/results/ResultsStates";

/** The session of each thread whose message is being sent, or null when the send failed. */
const startsInFlight = new Map<string, Promise<string | null>>();

function trackStart(incidentId: string, starting: Promise<{ sessionId: string }>): Promise<{ sessionId: string }> {
  // Two messages sent during one start end up in one turn, and either can carry its session, so a stop waits for both.
  const session = Promise.all([
    startsInFlight.get(incidentId),
    starting.then(({ sessionId }) => sessionId, () => null),
  ]).then(([earlier, own]) => earlier ?? own);
  startsInFlight.set(incidentId, session);
  void session.finally(() => {
    if (startsInFlight.get(incidentId) === session) startsInFlight.delete(incidentId);
  });
  return starting;
}

/**
 * Stops the running turn through its session; null while there is no session to cancel. A hook rather than a plain
 * helper, so the React Compiler keeps treating the handler as immutable and still compiles the page.
 */
function useTurnStop(sessionId: string | null, cancel: () => Promise<void>): (() => void) | null {
  if (sessionId === null) return null;
  return () => {
    void cancel();
  };
}

/** The composer's notice while no provider is configured, once the provider settings have loaded. */
function useProviderNotice(loaded: boolean, openSettings: () => void): ReactNode {
  const { t } = useTranslation();
  if (!loaded) return undefined;
  return (
    <ComposerBlockedNotice
      title={t("common.incidents.noChatModelIsConfigured")}
      description={t("common.incidents.addAnApiKeyIn")}
      actionLabel={t("common.incidents.openSettings")}
      onAction={openSettings}
    />
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

const NEW_INCIDENT_HEADER_BASE =
  "flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50 max-sm:h-11";

/** On the incident list the header's New incident is the page's primary action. */
const NEW_INCIDENT_HEADER_CLASS = `${NEW_INCIDENT_HEADER_BASE} bg-primary text-primary-foreground hover:bg-[hsl(var(--primary-hover))]`;

/**
 * Outlined inside an incident, where recovering or continuing that incident comes first, and while the list is empty,
 * where the empty state's New incident is the primary action.
 */
const NEW_INCIDENT_HEADER_QUIET_CLASS = `${NEW_INCIDENT_HEADER_BASE} border border-border bg-background text-foreground hover:bg-muted`;

function newIncidentHeaderClass(activeId: string | null, incidentCount: number): string {
  const onList = activeId === null || activeId.length === 0;
  return onList && incidentCount > 0 ? NEW_INCIDENT_HEADER_CLASS : NEW_INCIDENT_HEADER_QUIET_CLASS;
}

type IncidentLlmSelection = {
  providerKey: ModelCatalogProviderKey;
  model: string;
  thinkingEnabled?: boolean;
};

function IncidentCreatedAgo({ createdAt }: { createdAt: string }) {
  const { t } = useTranslation();
  const now = useNow();
  return shortRelativeTime(createdAt, t, now);
}

function waitsForApproval({
  state,
  isArchivedIncident,
  message,
  agent,
}: {
  state: AgentSessionState;
  isArchivedIncident: boolean;
  message: ChatMessage | undefined;
  agent: ReturnType<typeof useAgentService>;
}): boolean {
  if (state === "RUNNING" || isArchivedIncident) return false;
  return hasRunbookRunApproval(message) || (agent.decideMcpToolCall !== undefined && hasMcpToolApproval(message));
}

function IncidentPendingApprovals({
  activeIncident,
  isArchivedIncident,
  message,
  onApprovalDecided,
  agent,
}: {
  activeIncident: { state: string } | null;
  isArchivedIncident: boolean;
  message: ChatMessage | undefined;
  onApprovalDecided: (text: string) => void;
  agent: ReturnType<typeof useAgentService>;
}) {
  if (activeIncident === null || activeIncident.state === "RUNNING" || isArchivedIncident) {
    return null;
  }
  const decideMcpToolCall = agent.decideMcpToolCall;
  const mcpKey = message?.id === undefined ? "mcp" : `mcp:${message.id}`;
  return (
    <>
      <RunbookRunApproval key={message?.id} message={message} onDecided={onApprovalDecided} />
      {decideMcpToolCall !== undefined && (
        <McpToolApproval
          key={mcpKey}
          message={message}
          onDecide={(decision) => decideMcpToolCall(decision)}
          onDecided={onApprovalDecided}
        />
      )}
    </>
  );
}

export default function IncidentsPage({
  MessageListComponent = IncidentMessageList,
}: {
  MessageListComponent?: ComponentType<IncidentMessageListProps>;
}) {
  requireIncidentSessions();
  const { t } = useTranslation();
  const agent = useAgentService();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const activeId = searchParams.get("id");
  const {
    incidents,
    messagesMap,
    loadOlderMessages,
    appendThreadMessages,
    isDesktopIncidents,
  } = useIncidentPersistence(activeId);

  const viewMode = searchParams.get("view");
  const isHistoryContext = viewMode === "history";

  const {
    providerConfigs,
    providerConfigsLoaded,
    selectedProviderKey,
    setSelectedProviderKey,
    selectedModelId,
    setSelectedModelId,
    selectedAccessLevel,
    setSelectedAccessLevel,
    thinkingEnabled,
    setThinkingEnabled,
    configuredProviderKeys,
    selectedModelCapability,
  } = useIncidentProviderSelection(activeId);
  const sessionTokenUsage = useIncidentSessionStore((state) => selectIncidentTokenUsage(state.tokenUsage, activeId));
  const applySnapshotToIncident = useIncidentSessionStore((state) => state.applySnapshot);
  const connectorPorts = useDesktopConnectorPorts();

  // The id of the incident whose reader has scrolled up from the newest message, if any.
  const [scrolledUpIncidentId, setScrolledUpIncidentId] = useState<string | null>(null);
  const messageListRef = useRef<LegendListRef>(null);
  const citationRevealRef = useRef<CitationReveal | null>(null);
  /** Resumes following the newest output and scrolls to it. */
  const scrollMessagesToEndRef = useRef<((options: { animated: boolean }) => void) | null>(null);

  const activeIncident = incidents.find((i) => i.id === activeId) ?? null;
  const activeSessionId = activeIncident?.sessionId ?? null;
  const rawMessages = useMemo((): ChatMessage[] => {
    if (activeId === null) return [];
    return messagesMap[activeId] ?? [];
  }, [activeId, messagesMap]);
  const composerSupportsFiles = selectedModelCapability !== undefined;
  const composerAcceptedTypes = [
    ".csv", "text/csv", ".txt", "text/plain", ".md", ".markdown",
    "text/markdown", ".json", "application/json", ".yaml", ".yml",
    "text/yaml", "application/yaml",
  ];
  const composerFileAccept = composerSupportsFiles ? composerAcceptedTypes.join(",") : "";
  const {
    composerImages,
    setComposerImages,
    imageInputRef,
    fileInputRef,
    handlePickImages,
    handlePickFiles,
    handleAttachmentFilesSelected,
    handleComposerPaste,
    handleRemoveComposerImage,
  } = useIncidentComposerAttachments(selectedModelCapability, composerSupportsFiles);

  const queueEditor = useIncidentSessionStore((state) => state.queueEditor);
  const queue = useIncidentSessionStore((state) => activeId === null ? undefined : state.queues[activeId]);
  // The composer's whole message: its citations, then the draft.
  const setActiveDraft = (text: string) => {
    if (activeId === null) return;
    useIncidentDraftStore.getState().setComposedDraft(activeId, text);
  };
  const getActiveDraft = () => (activeId === null ? "" : readComposedDraft(activeId));
  const getMessageViewport = () => messageListRef.current?.getScrollableNode() ?? null;
  const revealCitation = useCallback<CitationReveal>((citation, onSettled) => {
    const reveal = citation.threadId === activeId ? citationRevealRef.current : null;
    if (reveal !== null) reveal(citation, onSettled);
    else revealCitationInList({ citation, messages: [], list: null, onSettled });
  }, [activeId]);
  const {
    composerQueue,
    editingId: queueEditingId,
    saveEdit: saveQueuedEdit,
    resume: resumeQueue,
  } = useComposerQueue({
    agent,
    editor: queueEditor,
    sessionId: activeSessionId,
    queue: queue ?? EMPTY_SESSION_QUEUE,
    isRunning: activeIncident?.state === "RUNNING",
    getPrompt: getActiveDraft,
    images: composerImages,
    setPrompt: setActiveDraft,
    setImages: setComposerImages,
  });

  // Desktop loads a thread's messages when it opens; until then there is nothing to explain.
  const activeMessagesLoaded = !isDesktopIncidents || (activeId !== null && messagesMap[activeId] !== undefined);
  // For incidents with no in-memory messages, show the prompt, and a note unless its turn is still starting
  const messages = useMemo((): ChatMessage[] => {
    if (
      activeIncident !== null &&
      activeMessagesLoaded &&
      rawMessages.length === 0 &&
      activeIncident.state !== "IDLE"
    ) {
      const result: ChatMessage[] = [];
      if (activeIncident.prompt.length > 0) {
        result.push({ kind: "user", text: activeIncident.prompt });
      }
      if (activeIncident.state === "RUNNING") return result;
      result.push({
        kind: "agent",
        iterations: [],
        activeIterationId: null,
        toolCalls: [],
        finalText: t("common.incidents.sessionDataUnavailable"),
        status: "done",
      });
      return result;
    }
    return rawMessages;
  }, [activeIncident, activeMessagesLoaded, rawMessages, t]);

  // ── actions ──────────────────────────────────────────────────────────────

  const handleNewIncident = () => {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    useIncidentListStore.getState().upsert({ id, title: "New Incident", createdAt: now, prompt: "", state: "IDLE" });
    // Pre-seed with current settings so new chats inherit the last used
    // provider/model/accessLevel rather than resetting to defaults.
    if (selectedProviderKey !== null) {
      saveProviderLock(id, selectedProviderKey, selectedModelId, selectedAccessLevel);
    }
    void navigate(`/incidents?id=${id}`);
  };

  const handleArchiveIncident = () => {
    if (activeId === null || activeIncident === null) return;

    const store = useIncidentListStore.getState();
    store.archive(activeId, new Date().toISOString());
    const nextIncidents = useIncidentListStore.getState().incidents;

    if (isHistoryContext) {
      void navigate("/incidents?view=history");
      return;
    }

    const remaining = nextIncidents.filter(
      (incident) => incident.id !== activeId && incident.archived !== true,
    );
    if (remaining.length > 0) {
      void navigate(`/incidents?id=${remaining[0].id}`);
    } else {
      void navigate("/incidents");
    }
  };

  const handleUnarchiveIncident = (incidentId: string) => {
    useIncidentListStore.getState().unarchive(incidentId);
    void navigate(`/incidents?id=${incidentId}`);
  };

  /** Sets the composer text and attachments, except for a customer report answer, which leaves the engineer's draft. */
  const setComposerUnlessIntake = (incidentId: string, fromIntake: boolean, text: string, images: ComposerAttachment[]) => {
    if (fromIntake) return;
    useIncidentDraftStore.getState().setComposedDraft(incidentId, text);
    setComposerImages(images);
  };

  const llmSelection = (providerKey: ModelCatalogProviderKey): IncidentLlmSelection => ({
    providerKey,
    model: selectedModelId,
    ...(selectedModelCapability?.supportsThinking === true && { thinkingEnabled }),
  });

  /**
   * Sends the composer text, or `intakeText`: an answer to a customer report question, which leaves the engineer's
   * own draft and attachments in the composer.
   */
  const handleSend = async (options?: {
    accessLevel?: AccessLevel;
    interactionMode?: InteractionMode;
    traitValues?: Record<string, boolean | string>;
  }, intakeText?: string) => {
    const fromIntake = intakeText !== undefined;
    const draft = activeId === null ? "" : readComposedDraft(activeId);
    const text = intakeText ?? draft.trim();
    const ready = canSendIncidentMessage(text, fromIntake ? 0 : composerImages.length, activeId, selectedProviderKey, selectedModelId);
    // Sending waits for the thread's history so the reply never lands on a thread shown as empty.
    if (!ready || !activeMessagesLoaded || activeId === null || selectedProviderKey === null || activeIncident?.archived === true) return;
    // Jump to the end and follow again, so the new message and its reply show even if the reader had scrolled up.
    scrollMessagesToEndRef.current?.({ animated: false });
    const wasRunning = activeIncident?.state === "RUNNING";
    const shouldContinueSession = activeSessionId !== null || wasRunning;
    const preview = normalizeIncidentPreview(text);
    const nextTitle = resolveIncidentTitle(activeIncident, text);
    const outgoingImages = fromIntake ? [] : composerImages;
    setComposerUnlessIntake(activeId, fromIntake, "", []);

    // Persist provider, model, and access level for this thread.
    saveProviderLock(activeId, selectedProviderKey, selectedModelId, options?.accessLevel ?? selectedAccessLevel);

    // The preview follows the user's prompt now, and the agent's reply once the turn settles.
    useIncidentListStore.getState().patch(activeId, {
      title: nextTitle,
      prompt: text,
      state: "RUNNING",
      ...(preview !== null && { lastMessagePreview: preview }),
    });

    const llm = llmSelection(selectedProviderKey);
    const sendInput = {
      continueSession: shouldContinueSession,
      text,
      sessionId: activeSessionId,
      attachments: outgoingImages,
      llm,
      incidentThreadId: activeId,
      accessLevel: options?.accessLevel ?? selectedAccessLevel,
      interactionMode: options?.interactionMode,
      traitValues: options?.traitValues,
    };

    // Lives outside the try so the React Compiler can lower its conditionals.
    const handleStartFailure = (err: unknown) => {
      const message = errorMessage(err);
      const isBusyAgentError =
        message.includes("still responding") ||
        message.includes("already running for this incident");

      if (isBusyAgentError) {
        setComposerUnlessIntake(activeId, fromIntake, text, outgoingImages);
        useIncidentListStore.getState().patch(activeId, { state: "RUNNING" });
        return;
      }

      console.error("Failed to start agent:", err);
      let operation = "agent.start";
      if (shouldContinueSession) {
        operation = "agent.send";
      }
      captureIncidentException(err, {
        operation,
        incidentId: activeId,
        providerKey: selectedProviderKey,
        modelId: selectedModelId,
        accessLevel: options?.accessLevel ?? selectedAccessLevel,
        interactionMode: options?.interactionMode ?? null,
        promptLength: text.length,
        attachmentCount: outgoingImages.length,
      });
      const failedTurn: ChatMessage[] = [
        { id: crypto.randomUUID(), kind: "user", text, attachments: outgoingImages },
        {
          id: crypto.randomUUID(),
          kind: "agent",
          iterations: [],
          activeIterationId: null,
          toolCalls: [],
          finalText: message,
          status: "error",
          errorMsg: message,
        },
      ];
      appendThreadMessages(activeId, failedTurn);
      // Main stores the error bubble as the preview, so show the same.
      const failedPreview = getIncidentPreviewFromMessages(failedTurn);
      useIncidentListStore.getState().patch(activeId, {
        state: "FAILED",
        sessionId: undefined,
        ...(failedPreview !== null && { lastMessagePreview: failedPreview }),
      });
    };

    try {
      const result = await trackStart(activeId, sendIncidentAgentMessage(agent, sendInput));
      useIncidentListStore.getState().patch(activeId, { sessionId: result.sessionId });
      try {
        const snapshot = await agent.getSnapshot(result.sessionId);
        if (snapshot !== null) {
          applySnapshotToIncident(activeId, snapshot, snapshot.sequence, true);
        }
      } catch (snapshotError: unknown) {
        console.warn(
          "Agent session started but initial snapshot retrieval failed:",
          snapshotError,
        );
        captureIncidentException(snapshotError, {
          operation: "getSnapshot",
          source: "handleSend:start",
          incidentId: activeId,
          sessionId: result.sessionId,
          providerKey: selectedProviderKey,
          modelId: selectedModelId,
        });
      }
    } catch (err: unknown) {
      handleStartFailure(err);
    }
  };

  /**
   * Queues the message after the running turn, or steers the turn with it. The runtime decides which: a turn that
   * cannot take a steer queues it. Nothing changes in the thread until the runtime's snapshot shows the message.
   */
  const handleSendWhileRunning = async (
    text: string,
    sessionId: string,
    options: { accessLevel?: AccessLevel; interactionMode?: InteractionMode; traitValues?: Record<string, boolean | string>; delivery?: AgentMessageDelivery } | undefined,
  ) => {
    if (activeId === null || selectedProviderKey === null) return;
    const incidentId = activeId;
    const outgoingImages = composerImages;
    const delivery = options?.delivery ?? "queue";
    setComposerUnlessIntake(incidentId, false, "", []);
    const llm = llmSelection(selectedProviderKey);
    // Lives outside the try so the React Compiler can lower its conditionals.
    const handleQueueFailure = (err: unknown) => {
      // Nothing was queued: give the engineer their message back.
      setComposerUnlessIntake(incidentId, false, text, outgoingImages);
      captureIncidentException(err, {
        operation: "agent.send",
        source: "handleSendWhileRunning",
        incidentId,
        providerKey: selectedProviderKey,
        modelId: selectedModelId,
        delivery,
      });
    };
    const sendInput = {
      continueSession: true,
      text,
      delivery,
      sessionId,
      attachments: outgoingImages,
      llm,
      incidentThreadId: incidentId,
      accessLevel: options?.accessLevel ?? selectedAccessLevel,
      interactionMode: options?.interactionMode,
      traitValues: options?.traitValues,
    };
    try {
      await sendIncidentAgentMessage(agent, sendInput);
      const snapshot = await agent.getSnapshot(sessionId);
      if (snapshot !== null) applySnapshotToIncident(incidentId, snapshot, snapshot.sequence, true);
    } catch (err: unknown) {
      handleQueueFailure(err);
    }
  };

  /** The composer's send: saves a queued message being edited, queues or steers while the agent runs, else sends. */
  const handleComposerSend = async (options?: Parameters<typeof handleSend>[0] & { delivery?: AgentMessageDelivery }) => {
    const text = getActiveDraft().trim();
    const ready = canSendIncidentMessage(text, composerImages.length, activeId, selectedProviderKey, selectedModelId);
    if (ready && queueEditingId !== null) {
      await saveQueuedEdit(text, composerImages);
      return;
    }
    if (ready && activeIncident?.state === "RUNNING" && activeSessionId !== null && activeIncident.archived !== true) {
      await handleSendWhileRunning(text, activeSessionId, options);
      return;
    }
    await handleSend(options);
  };

  const handleCancel = async () => {
    if (activeId === null) return;
    await stopThread(activeId, async () => {
      // A turn exists only once its message is sent, so an early stop waits for that.
      const starting = startsInFlight.get(activeId);
      const sessionId = starting === undefined ? activeSessionId : await starting;
      if (sessionId !== null) await agent.cancel(sessionId);
    });
  };
  const isStopping = useIsStopping(activeId);
  const stopActiveTurn = useTurnStop(activeSessionId, handleCancel);

  const incidentState: AgentSessionState = activeIncident?.state ?? "IDLE";
  const isArchivedIncident = activeIncident?.archived === true;
  const artifactCount = countIncidentArtifacts(messages, activeId);
  const hasWaitingAgentBubble = messages.some(hasWaitingAgentIndicator);
  const loadError = useIncidentListStore((state) => state.loadError);
  let loadFailure: ReactNode = null;
  if (loadError !== null) {
    loadFailure = (
      <FetchErrorState
        title={t("common.incidents.loadFailed")}
        error={loadError}
        onRetry={() => { loadDesktopIncidentList().catch(console.error); }}
      />
    );
  }
  const visibleIncidents = isHistoryContext ? incidents : incidents.filter((incident) => incident.archived !== true);

  const artifactsData = useIncidentArtifactsData({
    threadId: activeIncident === null ? "" : activeIncident.id,
    messages,
    sessionId: activeSessionId,
  });
  const artifactsPanel = useArtifactsDrawerState({
    incidentId: activeId,
    summary: artifactsData.summary,
    turnRunning: incidentState === "RUNNING",
  });
  const artifactsOpen = artifactsPanel.open;
  const connectorsRail = useConnectorsRailState({
    incidentId: activeId,
    runbookRailOpen: artifactsOpen,
    closeRunbookRail: artifactsPanel.close,
    ...connectorPorts,
  });

  // ── Thread status for UI state machine ────────────────────────────────────────
  const threadStatus: ThreadStatus = useMemo(() => {
    if (activeIncident === null) return "idle";
    if (incidentState === "RUNNING") return "streaming";
    if (incidentState === "IDLE") return "ready";
    return incidentState.toLowerCase() as ThreadStatus;
  }, [activeIncident, incidentState]);
  const hasConfiguredProvider =
    providerConfigsLoaded &&
    selectedProviderKey !== null &&
    selectedModelId.length > 0;
  // ── Callbacks must be declared before early returns (React hooks rule) ──────

  const handleNavigateToSettings = () => {
    let hash = "#coding-agents";
    if (hasManagedDesktopLlmApi()) {
      hash = "#llm-providers";
    }

    void navigate({
      pathname: "/app-settings",
      hash,
    });
  };
  const providerNotice = useProviderNotice(providerConfigsLoaded, handleNavigateToSettings);

  const isBlocked =
    activeIncident !== null &&
    !hasConfiguredProvider;
  const isActiveProcessing = threadStatus === "streaming";
  const customerReportIntake = useCustomerReportIntake({
    client: connectorPorts.customerReportIntake,
    threadId: activeIncident === null || isArchivedIncident ? null : activeId,
    busy: isActiveProcessing || activeIncident?.state === "RUNNING",
    send: (text) => handleSend({ accessLevel: selectedAccessLevel }, text),
  });
  let artifactsButtonClassName = "hover:bg-muted";
  if (artifactsOpen) {
    artifactsButtonClassName = "bg-muted text-foreground";
  }
  let artifactsTooltipLabel = t("common.incidents.showArtifacts");
  if (artifactsOpen) {
    artifactsTooltipLabel = t("common.incidents.hideArtifacts");
  }

  // ── Top-bar action buttons (shared) ──────────────────────────────────────

  const topBarActions = (
    <>
      {activeIncident !== null && (
        <ConnectorsRailTriggers state={connectorsRail} />
      )}
      {activeIncident !== null && artifactCount > 0 && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-pressed={artifactsOpen}
              data-tour="incidents-artifacts-btn"
              onClick={artifactsPanel.toggle}
              className={cn(
                "flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[13px] max-sm:h-11 transition-colors",
                artifactsButtonClassName,
              )}
            >
              <Layers size={14} aria-hidden="true" />
              {t("incidents.artifactsPanel.title")}
              {artifactCount > 0 && (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-xs">
                  {artifactCount}
                </span>
              )}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {artifactsTooltipLabel}
          </TooltipContent>
        </Tooltip>
      )}
      {isActiveProcessing && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={() => {
                void handleCancel();
              }}
              disabled={isStopping}
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[13px] max-sm:h-11 hover:bg-muted transition-colors disabled:opacity-50"
            >
              <X size={14} />
              {t("common.actions.cancel")}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t("common.incidents.cancelInvestigation")}
          </TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            data-tour="incidents-history-btn"
            onClick={() => {
              void navigate("/incidents?view=history");
            }}
            aria-label={t("common.incidents.incidentHistory")}
            className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border max-sm:size-11 hover:bg-muted transition-colors"
          >
            <History size={14} />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {t("common.incidents.incidentHistory")}
        </TooltipContent>
      </Tooltip>
      {activeIncident && isArchivedIncident && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={() => { handleUnarchiveIncident(activeIncident.id); }}
              aria-label={t("common.incidents.unarchiveIncident")}
              className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border max-sm:size-11 text-muted-foreground hover:bg-muted transition-colors"
            >
              <Upload size={14} />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t("common.incidents.unarchiveIncident")}
          </TooltipContent>
        </Tooltip>
      )}
      {activeIncident && !isArchivedIncident && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={handleArchiveIncident}
              disabled={isActiveProcessing}
              aria-label={t("common.incidents.archiveIncident")}
              className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border max-sm:size-11 text-muted-foreground hover:bg-muted transition-colors disabled:opacity-50"
            >
              <Archive size={14} />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t("common.incidents.archiveIncident")}
          </TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            data-tour="incidents-new-btn"
            className={newIncidentHeaderClass(activeId, visibleIncidents.length)}
            onClick={handleNewIncident}
            disabled={isActiveProcessing}
          >
            <SquarePen size={14} />
            {t("common.incidents.newIncident")}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {t("common.incidents.newIncident")}
        </TooltipContent>
      </Tooltip>
    </>
  );

  // ── History view ──────────────────────────────────────────────────────────

  const showHistoryView = !activeId;

  if (showHistoryView) {
    return (
      <PageShell>
        <div className="flex flex-1 flex-col overflow-hidden">
          <div className="bs-page-header flex min-h-[3.25rem] shrink-0 items-center gap-2 border-b border-border px-4 py-2 sm:px-6">
            <span className="flex-1 truncate text-lg font-semibold tracking-[-0.015em] text-foreground">
              {t("common.incidents.allIncidents")}
            </span>
            {topBarActions}
          </div>
          <div className="flex-1 overflow-y-auto px-6 py-6 page-enter">
            {loadFailure}
            {visibleIncidents.length === 0 && loadFailure === null && (
              <EmptyState
                className="py-20"
                icon={MessageSquare}
                title={t("common.incidents.emptyTitle")}
                description={t("common.incidents.emptyDescription")}
                action={
                  <Button onClick={handleNewIncident}>
                    <SquarePen />
                    {t("common.incidents.newIncident")}
                  </Button>
                }
              />
            )}
            {visibleIncidents.length > 0 && (
              <div
                data-tour="incidents-list"
                className="divide-y divide-border overflow-hidden rounded-lg border border-border"
              >
                {visibleIncidents.map((inc) => {
                  let incidentHref = `/incidents?id=${inc.id}`;
                  if (isHistoryContext) {
                    incidentHref = `/incidents?view=history&id=${inc.id}`;
                  }
                  let IncidentIcon = MessageSquare;
                  if (inc.archived === true) {
                    IncidentIcon = Archive;
                  }
                  const preview = normalizeIncidentPreview(
                    inc.lastMessagePreview,
                  );

                  return (
                    <div
                      key={inc.id}
                      className="group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/50"
                    >
                      <button
                        onClick={() => {
                          void navigate(incidentHref);
                        }}
                        className={cn(
                          "flex min-w-0 flex-1 items-center gap-3 text-left",
                          inc.archived === true && "opacity-50",
                        )}
                      >
                        <IncidentIcon
                          size={14}
                          className="shrink-0 text-muted-foreground"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-semibold leading-5 text-foreground">
                            {markHiddenCharacters(inc.title)}
                          </div>
                          {preview !== null && (
                            <div className="truncate text-[13px] leading-[18px] text-muted-foreground">
                              {markHiddenCharacters(translateAgentError(preview, t))}
                            </div>
                          )}
                          <div className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                            <IncidentCreatedAgo createdAt={inc.createdAt} />
                          </div>
                        </div>
                        <StatusPill state={inc.state} quiet />
                      </button>
                      {inc.archived === true && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              onClick={() => {
                                handleUnarchiveIncident(inc.id);
                              }}
                              aria-label={t(
                                "common.incidents.unarchiveIncident_2",
                              )}
                              className="flex size-7 items-center justify-center rounded-md border border-transparent text-muted-foreground opacity-0 transition-all hover:border-border hover:bg-muted hover:text-foreground group-hover:opacity-100"
                            >
                              <Upload size={14} />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent side="left">
                            {t("common.incidents.unarchiveIncident_2")}
                          </TooltipContent>
                        </Tooltip>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </PageShell>
    );
  }

  // ── Chat view ─────────────────────────────────────────────────────────────
  const messagesTopSpacerClass = isArchivedIncident ? "h-28" : "h-6";
  const lastMessage: ChatMessage | undefined = rawMessages[rawMessages.length - 1];
  const needsApproval = waitsForApproval({ state: incidentState, isArchivedIncident, message: lastMessage, agent });
  const showScrollIndicator =
    scrolledUpIncidentId !== null && scrolledUpIncidentId === activeId && rawMessages.length > 0;

  return (
    <CitationRevealContext.Provider value={revealCitation}>
    <PageShell>
      <div className="relative flex flex-1 flex-col overflow-hidden">
      <div inert={artifactsOpen || connectorsRail.open} className="flex min-h-0 flex-1 flex-col">
        {/* Top bar */}
        {/* Below 640px the title takes the first row, up to two lines, and the status and actions move below it. */}
        <div className="bs-page-header flex min-h-[3.25rem] shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border px-4 py-2 sm:flex-nowrap">
          {activeIncident !== null && (
            <>
              <div data-tour="incidents-title" className="min-w-0 basis-full sm:basis-auto">
                <EditableTitle
                  value={activeIncident.title}
                  disabled={isArchivedIncident}
                  onChange={(title) => {
                    if (isArchivedIncident || activeId === null) return;
                    useIncidentListStore.getState().patch(activeId, { title });
                  }}
                />
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <div className="flex items-center" title={t("common.incidentDetail.incidentStatus")}>
                  <div data-tour="incidents-status">
                    <ResponseStalledBadge messages={rawMessages}>
                      <StatusPill state={incidentState} interrupted={isLastAgentTurnInterrupted(rawMessages)} scoped needsInput={needsApproval} />
                    </ResponseStalledBadge>
                  </div>
                </div>
              </div>
            </>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {topBarActions}
          </div>
        </div>

        <div className="relative flex-1 overflow-hidden">
          <div data-testid="incident-chat-column" className="flex h-full flex-col">
            {/* Messages container with floating scroll button */}
            <div className="relative flex-1 overflow-hidden">
              <div className="absolute inset-0">
                {activeIncident === null && loadFailure}
                {activeIncident === null && loadFailure === null && (
                  <div className="page-enter flex h-full flex-col items-center justify-center gap-3 px-6 pb-6 pt-6 text-center text-muted-foreground">
                    <MessageSquare size={36} className="opacity-25" />
                    <p className="text-sm">
                      {t("common.incidents.createOrOpenAnIncident")}
                    </p>
                    <button
                      onClick={handleNewIncident}
                      className="flex items-center gap-1.5 rounded-lg border border-dashed border-border px-4 py-2 text-xs hover:border-primary/40 hover:text-foreground transition-colors"
                    >
                      <SquarePen size={14} />
                      {t("common.incidents.newIncident")}
                    </button>
                  </div>
                )}
                <TurnStopContext value={stopActiveTurn}>
                <CustomerReportIntakeChatContext.Provider value={customerReportIntake.chat}>
                  {activeIncident !== null && !isArchivedIncident && (
                    <CitationSelectionToolbar
                      key={activeIncident.id}
                      getViewport={getMessageViewport}
                      threadId={activeIncident.id}
                      onCite={(citation, anchor) => { addIncidentCitation(activeIncident.id, citation, anchor); }}
                    />
                  )}
                  {activeIncident !== null && (
                    <RunbookDraftsContext value={artifactsData.runbookResults.proposals}>
                    <MessageListComponent
                      key={activeId}
                      threadId={activeIncident.id}
                      messages={messages}
                      providerKey={selectedProviderKey}
                      listRef={messageListRef}
                      headerClassName={messagesTopSpacerClass}
                      onAtEndChange={(atEnd) => {
                        setScrolledUpIncidentId(atEnd ? null : activeId);
                      }}
                      scrollToEndRef={scrollMessagesToEndRef}
                      citationRevealRef={citationRevealRef}
                      onStartReached={() => { loadOlderMessages(activeIncident.id); }}
                    />
                    </RunbookDraftsContext>
                  )}
                </CustomerReportIntakeChatContext.Provider>
                </TurnStopContext>
              </div>

              {activeIncident !== null && isArchivedIncident && (
                <div className="pointer-events-none absolute inset-x-6 top-6 z-10 rounded-lg border border-border bg-background/95 px-4 py-3 text-sm text-muted-foreground shadow-sm backdrop-blur">
                  {t("common.incidents.thisIncidentIsArchivedAnd")}
                </div>
              )}

              {/* Outside the scroll container so it is not clipped; in the corner above the composer, clear of the
                  left-aligned answer controls. */}
              {showScrollIndicator && (
                <button
                  type="button"
                  onClick={() => {
                    scrollMessagesToEndRef.current?.({ animated: true });
                  }}
                  className="absolute bottom-3 right-4 z-10 flex size-9 items-center justify-center rounded-full border border-border bg-background text-foreground shadow-md transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                  aria-label={t("common.incidents.scrollToBottom")}
                >
                  <ArrowDown className="size-4" />
                </button>
              )}
            </div>

            <IncidentPendingApprovals
              activeIncident={activeIncident}
              isArchivedIncident={isArchivedIncident}
              message={lastMessage}
              onApprovalDecided={(text) => { void handleSend({ accessLevel: selectedAccessLevel }, text); }}
              agent={agent}
            />

            {/* Composer */}
            {activeIncident !== null && (
              <IncidentComposer
                key={activeId}
                incidentId={activeId}
                onSend={(options) => {
                  void handleComposerSend(options);
                }}
                onCancel={() => {
                  void handleCancel();
                }}
                isProcessing={isActiveProcessing}
                isStopping={isStopping}
                isBlocked={isBlocked}
                blockedNotice={providerNotice}
                isArchived={isArchivedIncident}
                composerImages={composerImages}
                onRemoveImage={handleRemoveComposerImage}
                onPickImages={handlePickImages}
                onPickFiles={handlePickFiles}
                onImageFilesSelected={(files) => {
                  void handleAttachmentFilesSelected(files);
                }}
                onPaste={(e) => {
                  void handleComposerPaste(e);
                }}
                imageInputRef={imageInputRef}
                fileInputRef={fileInputRef}
                selectedProviderKey={selectedProviderKey}
                selectedModelId={selectedModelId}
                onSelectProvider={setSelectedProviderKey}
                onSelectModel={setSelectedModelId}
                configuredProviderKeys={configuredProviderKeys}
                providerConfigs={providerConfigs}
                selectedModelCapability={selectedModelCapability}
                thinkingEnabled={thinkingEnabled}
                onThinkingToggle={() => { setThinkingEnabled((v) => !v); }}
                threadStatus={threadStatus}
                showThreadWaitingIndicator={!hasWaitingAgentBubble}
                composerFileAccept={composerFileAccept}
                tokenUsage={sessionTokenUsage}
                accessLevel={selectedAccessLevel}
                onAccessLevelChange={setSelectedAccessLevel}
                customerReportIntake={customerReportIntake.composer}
                queue={composerQueue}
                onResumeQueue={() => { void resumeQueue(); }}
              />
            )}
          </div>

        </div>
      </div>
      {activeIncident !== null && (
        <IncidentArtifactsDrawer
          key={`artifacts:${activeIncident.id}`}
          threadId={activeIncident.id}
          disabled={isArchivedIncident}
          isOpen={artifactsOpen}
          onClose={artifactsPanel.close}
          data={artifactsData}
          onRevisionRequested={(text) => { useIncidentDraftStore.getState().setDraft(activeId, text); }}
        />
      )}
      {activeIncident !== null &&
        (connectorPorts.resources !== undefined ||
          connectorPorts.operations !== undefined) && (
        <IncidentConnectorsRail
          key={`sources:${activeIncident.id}`}
          threadId={activeIncident.id}
          disabled={isArchivedIncident}
          isOpen={connectorsRail.open}
          view={connectorsRail.view}
          onViewChange={connectorsRail.setView}
          onClose={connectorsRail.close}
          resources={connectorPorts.resources}
          operations={connectorPorts.operations}
          data={connectorsRail.data}
        />
      )}
      </div>
    </PageShell>
    </CitationRevealContext.Provider>
  );
}
