/**
 * Composer — chat input area with T3Code-style toolbar.
 *
 * Toolbar layout:
 *   [ModelPicker v] [Traits v] [Mode] [Access v]           [Send/Stop]
 *
 * Keyboard: Enter sends (IME-guarded), Shift+Enter = newline. While the agent
 * runs, Enter queues and Ctrl/⌘+Enter steers (T3 Code's defaults); Alt+↑ edits
 * the last queued message and Ctrl/⌘+Shift+Enter steers the next one.
 * Attachments: plus icon left of textarea for images/files.
 */

import { listenForOutsideMouseDown } from "../lib/listenForOutsideMouseDown";
import {
  useCallback,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  AgentThreadTokenUsage,
  ComposerAttachment,
  SavedProviderConfig,
  ThreadStatus,
} from "./types";
import { cn } from "../lib/utils";
import {
  type ModelCatalogEntry,
  type ModelCatalogProviderKey,
  getComposerDefaultTraitValues,
  getEffectiveComposerOptions,
  getModelContextWindowLimit,
  providerSupportsPlanMode,
} from "@bitsentry-ce/core/features/llm/modelCatalog";
import { useTranslation } from "@bitsentry-ce/i18n";
import {
  FileText,
  ImagePlus,
  Loader2,
  Plus,
  X,
} from "lucide-react";
import { QuestionPrimaryButton } from "./ComposerQuestionCard";
import { CustomerReportQuestionPanel } from "./CustomerReportPanel";
import type { ComposerCustomerReportIntake } from "./useCustomerReportIntake";
import {
  RemediationFlowButtons,
  RemediationQuestionPanel,
  moveRemediationSelection,
  RemediationResumeChip,
  handleRemediationKeyDown,
  type ComposerRemediationFlow,
  type RemediationKeyControls,
} from "./RemediationQuestionPanel";
import { ModelPicker } from "./ModelPicker";
import type { AccessLevel, InteractionMode } from "./types";
import { DEFAULT_ACCESS_LEVEL, DEFAULT_INTERACTION_MODE } from "./types";
import { TraitsDropdown } from "./TraitsDropdown";
import { ModeToggle } from "./ModeToggle";
import { AccessSelector } from "./AccessSelector";
import { SendButton } from "./SendButton";
import { ContextIndicator } from "./ContextIndicator";
import { QueuedMessagesPanel, type ComposerQueue } from "./QueuedMessagesPanel";
import { resolveComposerDispatchMode } from "./composerDispatch";
import { CitationChip, type CitationCommentEditorState } from "./CitationControls";
import { CHAT_MESSAGE_MAX_LENGTH, CITATION_MAX_COMMENT_LENGTH, joinCitations, withCitationComment, type AssistantCitation } from "@bitsentry-ce/core/features/chat/citations";
import type { AgentMessageDelivery } from "../services/contracts";

/** A stable key per citation: where it quotes from, and which repeat of the same quote it is. */
function citationChipKeys(citations: AssistantCitation[]): string[] {
  const seen = new Map<string, number>();
  return citations.map((citation) => {
    const base = `${citation.sourceId}:${String(citation.start)}:${String(citation.end)}`;
    const repeat = seen.get(base) ?? 0;
    seen.set(base, repeat + 1);
    return `${base}:${String(repeat)}`;
  });
}

export interface ComposerProps {
  prompt: string;
  onPromptChange: (value: string) => void;
  onSend: (options?: {
    accessLevel?: AccessLevel;
    interactionMode?: InteractionMode;
    traitValues?: Record<string, string | boolean>;
    /** Set while the agent runs: queue after the turn, or steer into it. */
    delivery?: AgentMessageDelivery;
  }) => void;
  onCancel: () => void;
  /** The follow-ups waiting for the running turn. While one is being edited, sending saves the edit. */
  queue?: ComposerQueue;
  /** Releases a queue that a stop, timeout or failure paused. */
  onResumeQueue?: () => void;
  /** Quotes of the agent's answers that the message will cite. */
  citations?: AssistantCitation[];
  onRemoveCitation?: (index: number) => void;
  onCitationCommentChange?: (index: number, comment: string | undefined) => void;
  /** The comment editor of each citation, when the host keeps which one is open (Cite opens the new one's). */
  citationCommentEditor?: (index: number) => Omit<CitationCommentEditorState, "onSave" | "onSaveAndSend" | "restoreFocusRef">;
  isProcessing: boolean;
  /** A stop was requested and has not finished or failed yet; nothing can be sent until then. */
  isStopping?: boolean;
  isBlocked: boolean;
  /** Shown in place of the text area while blocked: what is missing and where to fix it. */
  blockedNotice?: ReactNode;
  isArchived: boolean;
  // Images
  composerImages: ComposerAttachment[];
  onRemoveImage: (id: string) => void;
  onPickImages: () => void;
  onPickFiles: () => void;
  onImageFilesSelected: (files: FileList | null) => void;
  onPaste: (event: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  /** The textarea node for hosts that focus it; keep the ref stable while the Composer is mounted. */
  textareaRef?: Ref<HTMLTextAreaElement>;
  imageInputRef: React.RefObject<HTMLInputElement | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  // Model selection
  selectedProviderKey: ModelCatalogProviderKey | null;
  selectedModelId: string;
  onSelectProvider: (key: ModelCatalogProviderKey) => void;
  onSelectModel: (modelId: string) => void;
  onSelectModelSelection?: (
    providerKey: ModelCatalogProviderKey,
    modelId: string,
  ) => void;
  configuredProviderKeys: ModelCatalogProviderKey[];
  providerConfigs: Record<string, SavedProviderConfig>;
  // Model capabilities
  selectedModelCapability: ModelCatalogEntry | undefined;
  thinkingEnabled: boolean;
  onThinkingToggle: () => void;
  // Placeholders
  placeholder?: string;
  // File accept types
  composerFileAccept?: string;
  attachmentError?: string | null;
  // Thread status
  threadStatus?: ThreadStatus;
  // Show a fallback while the agent snapshot has not created a ChatBubble yet.
  showThreadWaitingIndicator?: boolean;
  // Cumulative token usage for the current session (from final events)
  tokenUsage?: AgentThreadTokenUsage;
  // Controlled access level (managed by parent so it persists per-incident)
  accessLevel?: AccessLevel;
  onAccessLevelChange?: (level: AccessLevel) => void;
  // The open customer report question, when the agent asked one. The text area then holds the typed answer.
  customerReportIntake?: ComposerCustomerReportIntake;
  // The CVE remediation steps for this incident. A customer report question shows first; one card shows at a time.
  remediationFlow?: ComposerRemediationFlow;
  // A card the host owns, shown in the composer above the text while no question or remediation step is open and the
  // agent is idle. `chip` shows above the composer while the host keeps the card closed.
  hostPanel?: ComposerHostPanel;
}

export interface ComposerHostButton {
  label: string;
  run: () => void;
}

export interface ComposerHostPanel {
  card?: ReactNode;
  chip?: ReactNode;
  /** While the card shows, these replace the send button and the text area hides; the typed prompt stays for later. */
  buttons?: { back?: ComposerHostButton; primary: ComposerHostButton };
}


const remediationRegionStack: Array<(event: KeyboardEvent) => void> = [];
const remediationComposerRoots = new Set<HTMLDivElement>();

/** The host card shows while no question or step is open and the composer is idle; otherwise its chip shows. */
function hostPanelParts(
  hostPanel: ComposerHostPanel | undefined,
  { open, busy }: { open: unknown; busy: boolean },
): ComposerHostPanel {
  if (hostPanel === undefined || open !== undefined) return {};
  return !busy && hostPanel.card !== undefined ? { card: hostPanel.card, buttons: hostPanel.buttons } : { chip: hostPanel.chip };
}

function HostPanelButtons({ buttons, beforeRun }: { buttons: NonNullable<ComposerHostPanel["buttons"]>; beforeRun: () => void }) {
  return (
    <div className="flex items-center gap-1.5">
      {buttons.back !== undefined && (
        <button
          type="button"
          onClick={() => { beforeRun(); buttons.back?.run(); }}
          className="h-8 whitespace-nowrap rounded-[10px] px-3 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          {buttons.back.label}
        </button>
      )}
      <QuestionPrimaryButton label={buttons.primary.label} run={() => { beforeRun(); buttons.primary.run(); }} disabled={false} submitting={false} />
    </div>
  );
}

function getSeededTraitValues(
  model: ModelCatalogEntry | undefined,
  thinkingEnabled: boolean,
) {
  const defaults = getComposerDefaultTraitValues(model);
  if (defaults.thinking === undefined) return defaults;

  return { ...defaults, thinking: thinkingEnabled };
}

/** While a question or a remediation step is open, the text area holds its answer instead of the prompt. */
function composerTextBinding(question: ComposerCustomerReportIntake | undefined, remediation: ComposerRemediationFlow | undefined, prompt: string, onPromptChange: (value: string) => void, onPaste: (event: React.ClipboardEvent<HTMLTextAreaElement>) => void, disabled: boolean) {
  if (question !== undefined) {
    return { rows: question.question.multiline ? 3 : 2, value: question.answerText, onChange: question.setAnswerText, onPaste: () => {}, disabled: question.submitting };
  }
  if (remediation?.input !== undefined) {
    return { rows: 1, value: remediation.input.value, onChange: remediation.input.onChange, onPaste: () => {}, disabled: remediation.submitting };
  }
  return { rows: 3, value: prompt, onChange: onPromptChange, onPaste, disabled };
}

function QuestionSubmitButton({ question, onSubmit }: { question: ComposerCustomerReportIntake; onSubmit: () => void }) {
  const { t } = useTranslation();
  const label = t(question.editing ? "common.incidents.customerReport.update" : "common.incidents.customerReport.submit");
  return <QuestionPrimaryButton label={label} run={onSubmit} disabled={!question.canSubmit} submitting={question.submitting} />;
}

/** Alt+↑ edits the last queued message; Ctrl/⌘+Shift+Enter steers the next one. True when the key was handled. */
function handleQueueShortcut(e: React.KeyboardEvent<HTMLTextAreaElement>, queue: ComposerQueue): boolean {
  const queued = queue.messages.filter((message) => message.steer !== true);
  if (queued.length === 0) return false;
  const caretAtStart = e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0;
  if (e.key === "ArrowUp" && e.altKey && caretAtStart && queue.editingId === null) {
    e.preventDefault();
    queue.onEdit(queued[queued.length - 1]);
    return true;
  }
  if (e.key === "Enter" && e.shiftKey && (e.metaKey || e.ctrlKey) && queue.canSteer) {
    e.preventDefault();
    void queue.onSteer(queued[0].id);
    return true;
  }
  return false;
}

function getComposerOptions(model: ModelCatalogEntry | undefined) {
  return model === undefined ? [] : getEffectiveComposerOptions(model);
}

function composerCanSend(isBlocked: boolean, prompt: string, attachmentCount: number): boolean {
  if (isBlocked) return false;
  return prompt.trim().length > 0 || attachmentCount > 0;
}

function showsContextIndicator(isBlocked: boolean, tokenUsage: AgentThreadTokenUsage | undefined, contextWindowLimit: number | undefined): boolean {
  return !isBlocked && (tokenUsage !== undefined || contextWindowLimit !== undefined);
}

/** The toolbar row; the `hidden` class keeps it hidden while blocked, since its `flex` class would override the attribute. */
function composerToolbarClass(blocked: boolean): string {
  return cn("flex items-center justify-between gap-1.5 px-2.5 pb-2.5 sm:px-3 sm:pb-3", blocked && "hidden");
}

/** Why the send button is unavailable while the composer is blocked; undefined while it is not. */
function sendUnavailableReason(t: (key: string) => string, isBlocked: boolean, threadStatus: ThreadStatus | undefined): string | undefined {
  if (!isBlocked) return undefined;
  return threadStatus === "blocked_no_runbook" ? t("common.incidentDetail.sendNeedsRunbook") : t("common.incidentDetail.sendNeedsProvider");
}

function composerPlaceholder(t: (key: string) => string, isBlocked: boolean, threadStatus: ThreadStatus | undefined, question: ComposerCustomerReportIntake | undefined, remediation: ComposerRemediationFlow | undefined, placeholder: string | undefined): string {
  if (isBlocked) {
    return threadStatus === "blocked_no_runbook" ? t("common.incidents.createARunbookToEnable") : t("common.incidents.configureAProviderInSettings");
  }
  if (question !== undefined) {
    return question.question.placeholder ?? t("common.incidents.customerReport.placeholders.customAnswer");
  }
  if (remediation?.input !== undefined) return remediation.input.placeholder;
  return placeholder ?? t("common.incidents.describeTheSecurityIssueTo");
}

type ComposerTraitValues = ReturnType<typeof getComposerDefaultTraitValues>;

function useExternalThinkingEnabled(
  thinkingEnabled: boolean,
  setTraitValues: Dispatch<SetStateAction<ComposerTraitValues>>,
): void {
  const [previousThinkingEnabled, setPreviousThinkingEnabled] = useState(thinkingEnabled);
  if (previousThinkingEnabled === thinkingEnabled) return;
  setPreviousThinkingEnabled(thinkingEnabled);
  setTraitValues((prev) => {
    if (prev.thinking === undefined || prev.thinking === thinkingEnabled) return prev;
    return { ...prev, thinking: thinkingEnabled };
  });
}

function useComposerTraits(selectedModelCapability: ModelCatalogEntry | undefined, thinkingEnabled: boolean, onThinkingToggle: () => void) {
  const [traitValues, setTraitValues] = useState<Record<string, string | boolean>>(() =>
    getSeededTraitValues(selectedModelCapability, thinkingEnabled),
  );
  const [previousCapability, setPreviousCapability] = useState(selectedModelCapability);
  if (previousCapability !== selectedModelCapability) {
    setPreviousCapability(selectedModelCapability);
    setTraitValues(getSeededTraitValues(selectedModelCapability, thinkingEnabled));
  }
  useExternalThinkingEnabled(thinkingEnabled, setTraitValues);
  const handleTraitChange = (id: string, value: string | boolean) => {
    setTraitValues((prev) => ({ ...prev, [id]: value }));
    if (id === "thinking" && typeof value === "boolean" && value !== thinkingEnabled) onThinkingToggle();
  };
  return { traitValues, handleTraitChange };
}

function recordRefNode<T>(ref: Ref<T> | undefined, node: T | null): void {
  if (typeof ref === "function") ref(node);
  else if (ref !== undefined && ref !== null) ref.current = node;
}

export function Composer({
  prompt,
  onPromptChange,
  onSend,
  onCancel,
  isProcessing,
  isStopping = false,
  isBlocked,
  blockedNotice,
  isArchived,
  composerImages,
  onRemoveImage,
  onPickImages,
  onPickFiles,
  onImageFilesSelected,
  onPaste,
  textareaRef: externalTextareaRef,
  imageInputRef,
  fileInputRef,
  selectedProviderKey,
  selectedModelId,
  onSelectProvider,
  onSelectModel,
  onSelectModelSelection,
  configuredProviderKeys,
  providerConfigs,
  selectedModelCapability,
  thinkingEnabled,
  onThinkingToggle,
  placeholder,
  composerFileAccept,
  attachmentError,
  threadStatus,
  showThreadWaitingIndicator = false,
  tokenUsage,
  accessLevel: accessLevelProp,
  onAccessLevelChange,
  customerReportIntake,
  remediationFlow,
  hostPanel,
  queue,
  onResumeQueue,
  citations = [],
  onRemoveCitation,
  onCitationCommentChange,
  citationCommentEditor,
}: ComposerProps) {
  const { t } = useTranslation();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaNodeRef = useCallback((node: HTMLTextAreaElement | null) => {
    textareaRef.current = node;
    recordRefNode(externalTextareaRef, node);
  }, [externalTextareaRef]);

  // ── Local state ────────────────────────────────────────────────────────────
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const attachMenuRef = useCallback((element: HTMLDivElement | null) => element === null ? undefined : listenForOutsideMouseDown(element, () => { setAttachMenuOpen(false); }), [setAttachMenuOpen]);

  // Access level: use controlled prop when provided, otherwise internal state.
  const [accessLevelInternal, setAccessLevelInternal] = useState<AccessLevel>(DEFAULT_ACCESS_LEVEL);
  const accessLevel = accessLevelProp ?? accessLevelInternal;
  const setAccessLevel = (level: AccessLevel) => {
    setAccessLevelInternal(level);
    onAccessLevelChange?.(level);
  };
  const [interactionMode, setInteractionMode] = useState<InteractionMode>(DEFAULT_INTERACTION_MODE);
  const { traitValues, handleTraitChange } = useComposerTraits(selectedModelCapability, thinkingEnabled, onThinkingToggle);

  // ── Derived ────────────────────────────────────────────────────────────────
  const composerSupportsPhotos = Boolean(selectedModelCapability?.supportsImageInput);
  const question = isBlocked ? undefined : customerReportIntake;
  const focusTextarea = useCallback(() => { textareaRef.current?.focus({ preventScroll: true }); }, []);
  const questionPanelRef = useCallback((panel: HTMLElement | null) => {
    if (panel !== null) focusTextarea();
  }, [focusTextarea]);
  // The remediation card waits while the agent works and while a customer report question is open.
  const remediation = question === undefined && !isBlocked && !isProcessing && remediationFlow?.open === true ? remediationFlow : undefined;
  const remediationControlsRef = useRef<RemediationKeyControls>({ root: null, options: null, dismiss: null, primary: null, compact: false });
  const remediationRootRef = useCallback((node: HTMLDivElement | null) => {
    if (node === null) return;
    remediationControlsRef.current.root = node;
    remediationComposerRoots.add(node);
    return () => {
      remediationControlsRef.current.root = null;
      remediationComposerRoots.delete(node);
    };
  }, []);
  const remediationOptionsRef = useCallback((node: HTMLDivElement | null) => {
    remediationControlsRef.current.options = node;
    remediationControlsRef.current.compact = false;
  }, []);
  const remediationCompactOptionsRef = useCallback((node: HTMLDivElement | null) => {
    remediationControlsRef.current.options = node;
    remediationControlsRef.current.compact = true;
  }, []);
  const remediationDismissRef = useCallback((node: HTMLButtonElement | null) => { remediationControlsRef.current.dismiss = node; }, []);
  const remediationPrimaryRef = useCallback((node: HTMLButtonElement | null) => { remediationControlsRef.current.primary = node; }, []);
  const remediationPanelRef = useCallback((node: HTMLDivElement | null) => {
    if (node === null) return;
    const owner = node.ownerDocument;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      const insideComposer = target instanceof Node && [...remediationComposerRoots].some((root) => root.contains(target));
      if (!insideComposer && remediationRegionStack[remediationRegionStack.length - 1] !== onKeyDown) return;
      handleRemediationKeyDown(node, remediationControlsRef.current, event, !insideComposer);
    };
    remediationRegionStack.push(onKeyDown);
    owner.addEventListener("keydown", onKeyDown);
    return () => {
      owner.removeEventListener("keydown", onKeyDown);
      const index = remediationRegionStack.indexOf(onKeyDown);
      if (index >= 0) remediationRegionStack.splice(index, 1);
    };
  }, []);
  const showResumeChip = remediationFlow !== undefined && question === undefined && remediation === undefined;
  const asking = question !== undefined;
  const host = hostPanelParts(hostPanel, { open: question ?? remediation, busy: isBlocked || isProcessing });
  const highlighted = asking || remediation !== undefined || host.card !== undefined;
  const notice = isBlocked ? blockedNotice : undefined;
  const hidesText = (remediation !== undefined && remediation.input === undefined) || host.buttons !== undefined || notice !== undefined;
  // The chips sit in the text area, and a question hides them too.
  const chipsHidden = hidesText || question !== undefined;
  const hasAttachOptions =
    composerSupportsPhotos || composerFileAccept?.includes(".csv") === true;
  // The IPC schemas refuse a longer message, so it never leaves the composer.
  const messageTooLong = joinCitations(citations, prompt).length > CHAT_MESSAGE_MAX_LENGTH;
  const canSend = composerCanSend(isBlocked, prompt, composerImages.length + citations.length) && !messageTooLong && !isStopping;

  const composerOptions = getComposerOptions(selectedModelCapability);
  const contextWindowLimit = getModelContextWindowLimit(selectedModelCapability, traitValues);

  let showPlanMode = false;
  if (selectedProviderKey !== null) {
    showPlanMode = providerSupportsPlanMode(selectedProviderKey);
  }

  // Access level is controlled by Incidents.tsx (persisted/restored per incident).
  // No clamping needed here — the parent handles Codex-specific minimum.


  const isEditingQueuedMessage = queue?.editingId != null;
  const canSteer = queue?.canSteer === true;
  const submit = (alternate: boolean) => {
    commitHiddenCitationDrafts();
    let delivery: AgentMessageDelivery | undefined;
    if (isProcessing && !isEditingQueuedMessage) {
      const mode = resolveComposerDispatchMode({ running: true, canSteer, alternateModifier: alternate });
      delivery = mode === "steer" ? "steer" : "queue";
    }
    onSend({ accessLevel, interactionMode, traitValues, delivery });
  };

  // Chips keep their identity, and an open editor its draft, when an earlier chip is removed.
  const citationKeys = citationChipKeys(citations);
  // Without a host that tracks it, the composer keeps which citation's comment editor is open.
  const [openCommentIndex, setOpenCommentIndex] = useState<number | null>(null);
  const [citationDrafts, setCitationDrafts] = useState<Array<string | null>>([]);
  const setCitationDraft = (index: number, draft: string | null) => {
    setCitationDrafts((current) => {
      const next = [...current];
      next[index] = draft;
      return next;
    });
  };
  const removeCitation = (index: number) => {
    onRemoveCitation?.(index);
    setCitationDrafts((current) => current.filter((_, position) => position !== index));
    setOpenCommentIndex((current) => {
      if (current === null || current === index) return null;
      return current > index ? current - 1 : current;
    });
  };
  const commentEditorFor = (index: number): CitationCommentEditorState | undefined => {
    if (onCitationCommentChange === undefined) return undefined;
    const closeLocal = () => { setOpenCommentIndex((current) => (current === index ? null : current)); };
    const hosted = citationCommentEditor?.(index) ?? {
      open: openCommentIndex === index,
      onOpenChange: (open: boolean) => { if (open) setOpenCommentIndex(index); else closeLocal(); },
      onCancel: closeLocal,
    };
    const draft = citationDrafts[index] ?? null;
    return {
      ...hosted,
      draft,
      onDraftChange: (comment) => { setCitationDraft(index, comment); },
      settleDraft: () => {
        if (draft === null || draft.trim() === (citations[index]?.comment ?? "").trim()) {
          setCitationDraft(index, null);
          return true;
        }
        if (draft.length > CITATION_MAX_COMMENT_LENGTH) return false;
        const trimmed = draft.trim();
        onCitationCommentChange(index, trimmed.length > 0 ? trimmed : undefined);
        setCitationDraft(index, null);
        return true;
      },
      restoreFocusRef: textareaRef,
      onSave: (comment) => { onCitationCommentChange(index, comment); },
      // Command/Ctrl+Enter in the comment saves it and sends the message, when the message could be sent.
      onSaveAndSend: (comment) => {
        // Without a queue, a message cannot go out while the agent runs, nor past a question, step or card.
        if (isStopping || (isProcessing && queue === undefined) || chipsHidden || remediation !== undefined) return false;
        const next = citations.map((citation, position) => (position === index ? withCitationComment(citation, comment) : citation));
        if (!composerCanSend(isBlocked, prompt, composerImages.length + next.length)) return false;
        if (joinCitations(next, prompt).length > CHAT_MESSAGE_MAX_LENGTH) return false;
        onCitationCommentChange(index, comment);
        submit(false);
        return true;
      },
    };
  };
  const commitHiddenCitationDrafts = () => {
    citations.forEach((_, index) => {
      const editor = commentEditorFor(index);
      if (editor?.open !== true) return;
      if (editor.settleDraft?.() === true) editor.onOpenChange(false);
    });
  };

  // ── Keyboard: Enter sends, Shift+Enter newline ─────────────────────────────
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // In a compact remediation list, the arrow keys move the pick while the search text keeps the focus.
    if (remediation !== undefined && moveRemediationSelection(remediation, e.key)) {
      e.preventDefault();
      return;
    }
    if (e.nativeEvent.isComposing) return;
    const modifier = e.metaKey || e.ctrlKey;
    if (queue !== undefined && question === undefined && remediation === undefined && handleQueueShortcut(e, queue)) return;
    if (e.key !== "Enter" || e.shiftKey) return;
    if (question !== undefined) {
      e.preventDefault();
      if (question.canSubmit) {
        commitHiddenCitationDrafts();
        question.submit();
        focusTextarea();
      }
      return;
    }
    if (remediation !== undefined) {
      e.preventDefault();
      if (remediation.primary !== undefined && remediation.primary.disabled !== true && !remediation.submitting) {
        commitHiddenCitationDrafts();
        remediation.primary.run();
      }
      return;
    }
    if (canSend || isStopping) e.preventDefault();
    if (canSend) submit(modifier);
  };


  if (isArchived) return null;

  const placeholderText = composerPlaceholder(t, isBlocked, threadStatus, question, remediation, placeholder);
  const textBinding = composerTextBinding(question, remediation, prompt, onPromptChange, onPaste, isBlocked);

  let accessSelector: ReactNode = null;
  const shouldShowAccessSelector = selectedProviderKey !== null;
  if (shouldShowAccessSelector) {
    accessSelector = (
      <AccessSelector
        value={accessLevel}
        onChange={setAccessLevel}
        disabled={isProcessing}
      />
    );
  }

  // While blocked there is no model to measure against, so the context meter, which reads like a busy ring at a
  // glance, stays hidden.
  let contextIndicator: ReactNode = null;
  const actualUsage = tokenUsage?.kind === "estimate" ? undefined : tokenUsage;
  if (showsContextIndicator(isBlocked, tokenUsage, contextWindowLimit)) {
    contextIndicator = (
      <ContextIndicator
        inputTokens={actualUsage?.inputTokens ?? 0}
        outputTokens={actualUsage?.outputTokens ?? 0}
        contextTokens={actualUsage?.contextTokens}
        contextLimit={tokenUsage?.contextLimit ?? contextWindowLimit}
        kind={tokenUsage?.kind}
        sandboxTokenBudget={tokenUsage?.sandboxTokenBudget}
        providerDisplayName={selectedModelCapability?.displayName}
        usageUnavailable={actualUsage === undefined}
      />
    );
  }

  // The composer shares the conversation's centered 800px column (848px less its 24px gutters); below 640px the
  // gutters are 16px.
  return (
    <div className="mx-auto w-full max-w-[848px] shrink-0 px-4 pb-4 sm:px-6">
      {threadStatus === "streaming" && showThreadWaitingIndicator && (
        <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 size={11} />
          {t("common.incidents.aiIsResponding")}
        </div>
      )}
      {composerSupportsPhotos && (
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(event) => {
            onImageFilesSelected(event.target.files);
            event.currentTarget.value = "";
          }}
        />
      )}
      {showResumeChip && <RemediationResumeChip flow={remediationFlow} disabled={isProcessing || isBlocked} />}
      {host.chip}
      <input
        ref={fileInputRef}
        type="file"
        accept={composerFileAccept ?? ""}
        multiple
        className="hidden"
        onChange={(event) => {
          onImageFilesSelected(event.target.files);
          event.currentTarget.value = "";
        }}
      />
      {queue !== undefined && question === undefined && remediation === undefined && <QueuedMessagesPanel queue={queue} />}
      <div
        ref={remediationRootRef}
        data-tour="incidents-composer"
        className={cn(
          "group relative z-10 rounded-[20px] border bg-card transition-[border-color,box-shadow] duration-200",
          !isBlocked && !highlighted && "focus-within:border-ring/45",
          highlighted && "border-primary/40 shadow-[0_0_0_3px_hsl(var(--primary)/0.08)] dark:border-primary/40",
        )}
      >
        {notice}
        {question !== undefined && <CustomerReportQuestionPanel key={question.question.key} intake={question} onAction={() => { commitHiddenCitationDrafts(); focusTextarea(); }} rootRef={questionPanelRef} />}
        {remediation !== undefined && <RemediationQuestionPanel flow={remediation} panelRef={remediationPanelRef} optionsRef={remediationOptionsRef} compactOptionsRef={remediationCompactOptionsRef} dismissRef={remediationDismissRef} />}
        {host.card}
        {/* Textarea area with optional attach button */}
        <div className="relative px-3 pb-2 pt-3.5 sm:px-4 sm:pt-4" hidden={hidesText}>
          {citations.length > 0 && (
            <div className={cn("mb-2 flex flex-wrap gap-1.5", { hidden: question !== undefined })}>
              {citations.map((citation, index) => (
                <CitationChip
                  key={citationKeys[index]}
                  citation={citation}
                  onRemove={() => { removeCitation(index); }}
                  commentEditor={commentEditorFor(index)}
                  hidden={chipsHidden}
                />
              ))}
            </div>
          )}
          {messageTooLong && question === undefined && (
            <p role="alert" className="mb-2 text-xs text-destructive">{t("common.chat.citations.messageTooLong")}</p>
          )}
          {composerImages.length > 0 && (
            <div className="mb-3 flex flex-wrap gap-2">
              {composerImages.map((image) => {
                if (image.type === "image") {
                  return (
                    <div
                      key={image.id}
                      className="relative size-16 overflow-hidden rounded-lg border border-border/80 bg-background"
                    >
                      <img
                        src={image.dataUrl}
                        alt={image.name}
                        className="h-full w-full object-cover"
                      />
                      <button
                        type="button"
                        onClick={() => { onRemoveImage(image.id); }}
                        className="absolute right-1 top-1 rounded-full bg-background/80 p-0.5 text-muted-foreground hover:bg-background/90"
                        aria-label={t("common.incidents.removeAttachment", {
                          name: image.name,
                        })}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                }
                return (
                  <div
                    key={image.id}
                    className="flex max-w-72 items-center gap-2.5 rounded-lg border border-border/80 bg-background py-1.5 pl-2 pr-1.5 transition-colors hover:border-border"
                  >
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                      <FileText size={14} />
                    </span>
                    <span className="min-w-0 truncate text-xs font-medium text-foreground">
                      {image.name}
                    </span>
                    {image.type === "csv" && (
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {t("common.incidents.attachmentRows", {
                          rowCount: image.rowCount,
                          totalRowCount: image.totalRowCount,
                        })}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => { onRemoveImage(image.id); }}
                      className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      aria-label={t("common.incidents.removeAttachment", {
                        name: image.name,
                      })}
                    >
                      <X size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <div className="flex items-start gap-2">
            {/* Attach button (left of textarea) */}
            {hasAttachOptions && remediation === undefined && (
              <div ref={attachMenuRef} className="relative z-40 mt-0.5 shrink-0">
                <button
                  type="button"
                  onClick={() => { setAttachMenuOpen((v) => !v); }}
                  disabled={isBlocked}
                  className={cn(
                    "flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors",
                    "hover:bg-accent hover:text-foreground/80 disabled:cursor-not-allowed disabled:opacity-50",
                    attachMenuOpen && "bg-accent text-foreground/80",
                  )}
                  aria-label={t("common.incidents.composerOptions")}
                >
                  <Plus size={16} />
                </button>

                {attachMenuOpen && (
                  <div className="absolute bottom-full left-0 mb-2 min-w-[180px] rounded-xl border border-border bg-popover p-1.5 shadow-lg">
                    {composerSupportsPhotos && (
                      <button
                        type="button"
                        onClick={() => {
                          onPickImages();
                          setAttachMenuOpen(false);
                        }}
                        disabled={composerImages.length >= 4}
                        className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <ImagePlus size={14} className="shrink-0 text-muted-foreground" />
                        {t("common.incidents.addPhotos")}
                      </button>
                    )}
                    {composerFileAccept?.includes(".csv") === true && (
                      <button
                        type="button"
                        onClick={() => {
                          onPickFiles();
                          setAttachMenuOpen(false);
                        }}
                        disabled={composerImages.length >= 4}
                        className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <FileText
                          size={14}
                          className="shrink-0 text-muted-foreground"
                        />
                        {t("common.incidents.addFiles")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            <textarea
              ref={textareaNodeRef}
              rows={textBinding.rows}
              value={textBinding.value}
              onChange={(e) => { textBinding.onChange(e.target.value); }}
              onKeyDown={handleKeyDown}
              onPaste={(event) => { textBinding.onPaste(event); }}
              disabled={textBinding.disabled}
              placeholder={placeholderText}
              className="w-full flex-1 resize-none bg-transparent p-0 pt-1 text-sm leading-5 outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
            />
          </div>
          {attachmentError !== undefined && attachmentError !== null && (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {attachmentError}
            </p>
          )}
        </div>

        {/* ── Toolbar ─────────────────────────────────────────────────────── */}
        {/* While a notice blocks the composer there is no model to pick or message to send; the notice carries the recovery. */}
        <div className={composerToolbarClass(notice !== undefined)} hidden={notice !== undefined}>
          {/* Left: model picker + traits + mode + access */}
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            {/* Model picker */}
            <ModelPicker
              selectedProviderKey={selectedProviderKey}
              selectedModelId={selectedModelId}
              onSelectProvider={onSelectProvider}
              onSelectModel={onSelectModel}
              onSelectModelSelection={onSelectModelSelection}
              configuredProviderKeys={configuredProviderKeys}
              providerConfigs={providerConfigs}
              threadStatus={threadStatus}
              disabled={isProcessing}
            />

            {/* Traits dropdown (capability-gated) */}
            <TraitsDropdown
              options={composerOptions}
              values={traitValues}
              onChange={handleTraitChange}
              disabled={isProcessing}
            />

            {/* Mode toggle (hidden if provider doesn't support plan mode) */}
            {showPlanMode && (
              <ModeToggle
                value={interactionMode}
                onChange={setInteractionMode}
                disabled={isProcessing}
              />
            )}

            {/* Access selector: only meaningful for CLI providers. Some CLI
                providers need tool-capable access for incident runbook tools. */}
            {accessSelector}

          </div>

          {/* Right: context + send / stop */}
          <div data-tour="incidents-send-btn" className="flex shrink-0 items-center gap-2">
            {contextIndicator}
            {question !== undefined && <QuestionSubmitButton question={question} onSubmit={() => { commitHiddenCitationDrafts(); question.submit(); focusTextarea(); }} />}
            {remediation !== undefined && <RemediationFlowButtons flow={remediation} beforeRun={commitHiddenCitationDrafts} primaryRef={remediationPrimaryRef} />}
            {host.buttons !== undefined && <HostPanelButtons buttons={host.buttons} beforeRun={commitHiddenCitationDrafts} />}
            {question === undefined && remediation === undefined && host.buttons === undefined && (
              <SendButton
                isRunning={isProcessing}
                isStopping={isStopping}
                canSend={canSend}
                canSteer={canSteer}
                canResume={!isProcessing && queue?.held === true && queue.messages.length > 0}
                isEditingQueuedMessage={isEditingQueuedMessage}
                unavailableReason={sendUnavailableReason(t, isBlocked, threadStatus)}
                onSubmit={submit}
                onResume={() => { onResumeQueue?.(); }}
                onInterrupt={onCancel}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
