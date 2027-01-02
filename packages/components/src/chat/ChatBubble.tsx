import { useCopyFeedback } from "../hooks/useCopyFeedback";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { useNow } from "../hooks/useNow";
import type { JsonObject } from '../json.types'
import {
  memo,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import type { ChatMessage, AgentIteration } from "./types";
import { TurnTimeline } from "./TurnTimeline";
import { isInterruptedAgentTurn } from "./runtimeProjection";
import { isTurnStalled } from "./turnTimelineRows";
import { CitationCard } from "./CitationControls";
import { splitCitations, type MessageSegment } from "@bitsentry-ce/core/features/chat/citations";
import { useTranslation } from "@bitsentry-ce/i18n";
import {
  CheckIcon,
  CopyIcon,
  FileText,
  MessageCircle,
  MessageSquareText,
  Pencil,
  ShieldAlert,
} from "lucide-react";
import {
  editableIntakeFields,
  parseCustomerReportAnswerMessage,
  parseCustomerReportDismissMessage,
  parseCustomerReportMessage,
  type CustomerReportAnswerHeader,
  type CustomerReportMessageHeader,
  type EditableIntakeField,
} from "@bitsentry-ce/core/features/connectors";
import { CustomerReportInternalBadge } from "./CustomerReportPanel";
import { formatReceivedAt, intakeQuestionTitle } from "./customerReport";
import { useCustomerReportIntakeChat } from "./useCustomerReportIntake";
import { getProviderLogo } from "./ProviderLogos";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { cn } from "../lib/utils";
import { translateAgentError } from "../lib/translate-agent-error";

type AgentMessage = Extract<ChatMessage, { kind: "agent" }>;
type UserMessage = Extract<ChatMessage, { kind: "user" }>;

/** Shows a received time in the report's own zone, with the offset the engineer recorded; null when not provided. */
export function formatCustomerReportReceivedAt(header: Pick<CustomerReportMessageHeader, "receivedAt" | "timeZone">, locale?: string): string | null {
  return header.receivedAt === null ? null : formatReceivedAt(header.receivedAt, header.timeZone, locale);
}

const isEditable = (field: string): field is EditableIntakeField => (editableIntakeFields as readonly string[]).includes(field);

/**
 * The saved report as a card. A corrected report shows its newest answers in place, so the timeline keeps one card
 * per report; Edit lets the engineer change one answer.
 */
function CustomerReportChip({ header }: { header: CustomerReportMessageHeader }) {
  const { t, i18n } = useTranslation();
  const chat = useCustomerReportIntakeChat();
  const intake = chat?.intake;
  let current = header;
  if (intake != null && header.intakeId === intake.id && intake.status === "saved" && intake.answers.channel !== undefined) {
    current = { ...header, channel: intake.answers.channel, sender: intake.answers.sender ?? null, receivedAt: intake.answers.receivedAt ?? null, subject: intake.answers.subject ?? undefined };
  }
  const receivedAt = formatCustomerReportReceivedAt(current, i18n?.language);
  const source = [
    current.sender === null ? t("common.incidents.customerReport.senderNotProvided") : t("common.incidents.customerReport.fromSender", { sender: current.sender }),
    receivedAt === null ? t("common.incidents.customerReport.receivedNotProvided") : t("common.incidents.customerReport.receivedOn", { receivedAt }),
  ].join(" · ");
  const canEdit = chat?.canEdit === true && current !== header;
  return (
    <div className="flex w-full flex-col gap-1.5 rounded-xl border border-border/60 bg-background/50 py-2 pl-2 pr-3">
      <div className="flex items-center gap-2.5">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
          <MessageSquareText size={14} />
        </span>
        <span className="min-w-0 truncate text-xs font-medium">
          {t("common.incidents.customerReport.title")} · {t(`common.incidents.customerReport.channels.${current.channel}`)}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {canEdit && (
            <button
              type="button"
              onClick={chat.chooseEdit}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-primary/10 hover:text-foreground dark:hover:bg-primary/15 dark:hover:text-primary"
            >
              <Pencil size={11} aria-hidden="true" />
              {t("common.incidents.customerReport.edit")}
            </button>
          )}
          <CustomerReportInternalBadge label={t("common.incidents.customerReport.internalOnly")} />
        </span>
      </div>
      <div className="pl-[38px] text-xs text-muted-foreground">{source}</div>
      {current.subject !== undefined && current.subject !== null && (
        <div className="pl-[38px] text-xs text-foreground">{t("common.incidents.customerReport.subjectLine", { subject: current.subject })}</div>
      )}
      <div className="pl-[38px] text-xs text-[hsl(var(--warning-text))]">{t("common.incidents.customerReport.unverified")}</div>
    </div>
  );
}

/** An answered customer report question stays in the timeline as one quiet row, like T3 Code's answered input. */
function CustomerReportAnswerRow({ header }: { header: CustomerReportAnswerHeader }) {
  const { t } = useTranslation();
  const chat = useCustomerReportIntakeChat();
  const intake = chat?.intake;
  const field = header.field;
  const own = intake !== null && intake !== undefined && intake.id === header.intakeId;
  const canEdit = chat?.canEdit === true && own && isEditable(field) && intake.answers[field] !== undefined && header.edit !== true;
  return (
    <div className="flex min-w-0 items-center gap-2 pl-[38px] text-xs text-muted-foreground">
      <MessageCircle size={14} className="shrink-0 text-primary" aria-hidden="true" />
      <span className="whitespace-nowrap">{intakeQuestionTitle(t, field, own ? intake.answers.channel : undefined)}</span>
      <span className="min-w-0 truncate font-medium text-foreground">{header.answer}</span>
      {header.edit === true && <span className="shrink-0 text-xs">{t("common.incidents.customerReport.changed")}</span>}
      {canEdit && isEditable(field) && (
        <button
          type="button"
          onClick={() => { chat.edit(field); }}
          aria-label={t("common.incidents.customerReport.changeAnswer")}
          className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-primary/10 hover:text-foreground dark:hover:bg-primary/15 dark:hover:text-primary"
        >
          <Pencil size={11} />
        </button>
      )}
    </div>
  );
}

function CustomerReportIntakeMessage({ msg }: { msg: UserMessage }) {
  const { t } = useTranslation();
  if (parseCustomerReportDismissMessage(msg.text) !== null) {
    return (
      <div className="flex items-center gap-2 pl-[38px] text-xs text-muted-foreground">
        <MessageCircle size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        {t("common.incidents.customerReport.dismissed")}
      </div>
    );
  }
  const answer = parseCustomerReportAnswerMessage(msg.text);
  if (answer === null) return null;
  const report = answer.header.edit === true ? null : parseCustomerReportMessage(answer.body);
  return (
    <div className="space-y-3">
      {answer.header.field !== "reportText" && answer.header.field !== "confirm" && <CustomerReportAnswerRow header={answer.header} />}
      {report !== null && (
        <div className="flex justify-end">
          <div className="max-w-[75%] space-y-2 rounded-2xl bg-muted px-4 py-2.5 text-sm leading-[22px]">
            <CustomerReportChip header={report.header} />
            {report.body.length > 0 && <div className="whitespace-pre-wrap break-words">{report.body}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

/** Whether a user message is a customer report answer or dismissal, which renders as a quiet row, not a bubble. */
export function isCustomerReportIntakeMessage(text: string): boolean {
  return parseCustomerReportAnswerMessage(text) !== null || parseCustomerReportDismissMessage(text) !== null;
}

function UserChatBubble({ msg }: { msg: UserMessage }) {
  const { t } = useTranslation();
  const message = isCustomerReportIntakeMessage(msg.text) ? <CustomerReportIntakeMessage msg={msg} /> : <UserTextBubble msg={msg} t={t} />;
  if (msg.sentBy === undefined) return message;
  return (
    <div className="space-y-1">
      {message}
      <p className="truncate text-right text-xs text-muted-foreground">{t("common.incidents.sentBy", { name: markHiddenCharacters(msg.sentBy) })}</p>
    </div>
  );
}

function UserTextBubble({ msg, t }: { msg: UserMessage; t: (key: string, values?: JsonObject) => string }) {
  const report = parseCustomerReportMessage(msg.text);
  const attachments = msg.attachments ?? [];
  let attachmentsContent: ReactNode = null;
  if (attachments.length > 0) {
    attachmentsContent = (
      <div className="flex flex-wrap gap-2">
        {attachments.map((attachment) => {
          if (attachment.type === "image") {
            return (
              <img
                key={attachment.id}
                src={attachment.dataUrl}
                alt={attachment.name}
                className="max-h-40 w-[calc(50%-0.25rem)] grow rounded-xl border border-border/60 object-cover"
              />
            );
          }
          return (
            <div
              key={attachment.id}
              className="flex w-full items-center gap-2.5 rounded-xl border border-border/60 bg-background/50 py-2 pl-2 pr-3"
            >
              <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <FileText size={14} />
              </span>
              <span className="min-w-0 truncate text-xs font-medium">
                {attachment.name}
              </span>
              {attachment.type === "csv" && (
                <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
                  {t("common.incidents.attachmentRows", {
                    rowCount: attachment.rowCount,
                    totalRowCount: attachment.totalRowCount,
                  })}
                </span>
              )}
            </div>
          );
        })}
      </div>
    );
  }
  const bodyText = report === null ? msg.text : report.body;
  let textContent: ReactNode = null;
  if (bodyText.length > 0) {
    textContent = (
      <div className="whitespace-pre-wrap break-words">
        {messageBlocks(bodyText).map((segment, index, segments) => {
          if (segment.kind === "text") {
            return <span key={index}>{segment.text}</span>;
          }
          return (
            <CitationCard
              key={index}
              citation={segment.citation}
              leading={index === 0}
              trailing={index === segments.length - 1}
            />
          );
        })}
      </div>
    );
  }

  return (
    <div className="flex justify-end">
      <div className="max-w-[75%] space-y-2 rounded-2xl bg-muted px-4 py-2.5 text-sm leading-[22px]">
        {report !== null && <CustomerReportChip header={report.header} />}
        {attachmentsContent}
        {textContent}
      </div>
    </div>
  );
}

/** A message's text and quote cards. Cards are blocks, so the spaces that join them to the text are dropped. */
function messageBlocks(text: string): MessageSegment[] {
  const segments = splitCitations(text);
  return segments.flatMap((segment, index): MessageSegment[] => {
    if (segment.kind === "citation") return [segment];
    let value = segment.text;
    if (segments[index - 1]?.kind === "citation") value = value.trimStart();
    if (segments[index + 1]?.kind === "citation") value = value.trimEnd();
    return value.length === 0 ? [] : [{ kind: "text" as const, text: value }];
  });
}

function getVisibleIterationText(
  msg: AgentMessage,
  iter: AgentIteration,
  isLastIteration: boolean,
): string {
  if (iter.text.length > 0) return iter.text;
  if (isLastIteration) return msg.finalText ?? "";
  return "";
}

export function hasWaitingAgentIndicator(msg: ChatMessage): boolean {
  if (msg.kind !== "agent") return false;
  if (msg.status !== "thinking" && msg.status !== "streaming") return false;
  if (msg.iterations.length === 0) return true;
  if (msg.activeIterationId === null) return false;
  return msg.iterations.some((iter) => iter.id === msg.activeIterationId);
}

export function shouldRenderIterationText(
  msg: AgentMessage,
  isLastIteration: boolean,
): boolean {
  if (isLastIteration) return true;

  const finalResponse = (msg.finalText ?? "").trim();
  return !(msg.status === "done" && finalResponse.length > 0);
}

export function getCopyableMarkdown(msg: AgentMessage): string {
  const renderedIterations = msg.iterations
    .map((iter, index, iterations) => {
      const isLastIteration = index === iterations.length - 1;
      if (!shouldRenderIterationText(msg, isLastIteration)) {
        return "";
      }

      return getVisibleIterationText(msg, iter, isLastIteration).trim();
    })
    .filter((text) => text.length > 0)
    .join("\n\n");

  if (renderedIterations.length > 0) {
    return renderedIterations;
  }

  return (msg.finalText ?? "").trim();
}

/** The answer row's 28px ghost icon buttons; hosts that add their own actions to the row reuse it. */
export const answerActionButtonClassName =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

const CopyResponseTooltip = memo(function CopyResponseTooltip({ label, copied, buttonRef }: { label: string; copied: boolean; buttonRef: RefObject<HTMLButtonElement | null> }) {
  const Icon = copied ? CheckIcon : CopyIcon;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button ref={buttonRef} type="button" aria-label={label} className={answerActionButtonClassName}>
          <Icon className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="text-xs">{label}</TooltipContent>
    </Tooltip>
  );
});

/** Whether the turn is working: running and not stalled. A stalled turn's row carries the warning instead. */
function isWorkingTurn(msg: AgentMessage, nowMs: number): boolean {
  return (msg.status === "thinking" || msg.status === "streaming") && !isTurnStalled(msg, nowMs);
}

function renderProviderLogo(providerKey: string | null | undefined): ReactNode {
  if (providerKey === undefined || providerKey === null) {
    return <ShieldAlert size={14} className="text-muted-foreground" />;
  }
  const ProviderLogo = getProviderLogo(providerKey);
  if (ProviderLogo === null) {
    return <ShieldAlert size={14} className="text-muted-foreground" />;
  }
  return <ProviderLogo size={14} />;
}

/** The provider's logo, with an activity dot while the turn works. */
function AgentAvatar({ providerKey, working }: { providerKey: string | null | undefined; working: boolean }) {
  return (
    <div
      className={cn(
        "relative mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-muted transition-colors",
        working && "border-primary/25 bg-primary/5",
      )}
    >
      {renderProviderLogo(providerKey)}
      {working && (
        <span
          className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-primary/70 shadow-[0_0_0_3px_hsl(var(--background))]"
          aria-hidden="true"
        />
      )}
    </div>
  );
}

export const ChatBubble = memo(function ChatBubble({
  msg,
  providerKey,
  collapsedJsonLabel,
  actions,
  children,
}: {
  msg: ChatMessage;
  providerKey?: string | null;
  collapsedJsonLabel?: string;
  /**
   * Host content that is part of an agent's reply, such as rows the reader can act on. It sits under the reply
   * text and above the answer row, so copy and the host's actions stay last.
   */
  children?: ReactNode;
  /**
   * More controls for the answer row, after copy, such as a host's feedback buttons. The reply is the
   * `group/answer` hover and focus group, so an action can reveal its label while the reader is on the reply.
   */
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  const shouldTickElapsed =
    msg.kind === "agent" &&
    (msg.status === "thinking" ||
      msg.status === "streaming" ||
      msg.iterations.some((iter) => iter.status === "thinking"));
  const nowMs = useNow(shouldTickElapsed ? 1000 : null);
  const { copied, confirmCopy } = useCopyFeedback(1200);
  const copyButtonRef = useRef<HTMLButtonElement>(null);

  if (msg.kind === "user") {
    return <UserChatBubble msg={msg} />;
  }

  const copyableMarkdown = getCopyableMarkdown(msg);

  let copyResponseButton: ReactNode = null;
  if (copyableMarkdown.length > 0) {
    copyResponseButton = <CopyResponseTooltip label={t(copied ? "common.markdown.copied" : "common.markdown.copyResponseMarkdown")} copied={copied} buttonRef={copyButtonRef} />;
  }

  let errorStatusContent: ReactNode = null;
  if (msg.status === "error" || msg.status === "cancelled") {
    let statusText = t("common.incidents.errorWithMessage", {
      message: translateAgentError(msg.errorMsg ?? "", t),
    });
    if (msg.status === "cancelled") {
      statusText = t("common.incidents.sessionCancelled");
      if (isInterruptedAgentTurn(msg)) {
        statusText = t("common.incidents.sessionInterrupted");
      }
    }

    errorStatusContent = (
      <p className="text-xs italic text-muted-foreground">{statusText}</p>
    );
  }

  return (
    <div className="group/answer flex gap-3">
      <AgentAvatar providerKey={providerKey} working={isWorkingTurn(msg, nowMs)} />
      <div className="min-w-0 flex-1 pt-0.5">
        <div className="min-w-0 flex-1 space-y-3">
          <TurnTimeline msg={msg} nowMs={nowMs} collapsedJsonLabel={collapsedJsonLabel} />

          {errorStatusContent}

          {children}

          {(copyResponseButton !== null || actions !== undefined) && (
            <div className="-ml-1.5 flex flex-wrap items-center gap-0.5" onClick={(event) => {
              const button = copyButtonRef.current;
              if (button === null || !(event.target instanceof Node) || !button.contains(event.target)) return;
              void navigator.clipboard?.writeText(copyableMarkdown).then(confirmCopy).catch(() => {});
            }}>
              {copyResponseButton}
              {actions}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
