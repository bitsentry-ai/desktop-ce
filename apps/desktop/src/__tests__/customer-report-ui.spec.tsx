// @vitest-environment jsdom

import React, { useMemo, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CustomerReportIntakeService,
  formatCustomerReportMessage,
  parseCustomerReportAnswerMessage,
  parseCustomerReportDismissMessage,
  type CustomerReport,
  type CustomerReportInput,
  type CustomerReportIntake,
  type CustomerReportIntakeStart,
} from "@bitsentry-ce/core/features/plugins";
import { ChatBubble } from "@bitsentry-ce/components/chat/ChatBubble";
import { Composer } from "@bitsentry-ce/components/chat/Composer";
import { CustomerReportIntakeChatContext, useCustomerReportIntake } from "@bitsentry-ce/components/chat/useCustomerReportIntake";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";
import { spyOnTranslation } from "./helpers/spyOnTranslation";

spyOnTranslation((key) => key);

const K = "common.incidents.customerReport";
const THREAD = "thread-1";
// The engineer works in Jakarta; typed times are read on that clock. 09:00 in Jakarta.
process.env.TZ = "Asia/Jakarta";
const NOW = new Date("2026-10-17T02:00:00.000Z");

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The stores a host keeps; the service is the same one Desktop and the Dashboard use. */
function intakeService() {
  const intakes = new Map<string, CustomerReportIntake>();
  const reports: CustomerReport[] = [];
  const service = new CustomerReportIntakeService({
    latest: async (threadId) => [...intakes.values()].filter((row) => row.threadId === threadId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null,
    get: async (threadId, id) => { const row = intakes.get(id); return row?.threadId === threadId ? row : null; },
    save: async (intake) => { intakes.set(intake.id, intake); return intake; },
  }, {
    save: async (input: CustomerReportInput, submittedBy: string) => {
      const existing = reports.find((row) => row.clientRequestId === input.clientRequestId);
      if (existing) return existing;
      const row = { ...input, id: crypto.randomUUID(), submittedBy, operationId: null, supersededById: null, createdAt: NOW.toISOString() };
      reports.push(row);
      return row;
    },
    get: async (threadId, id) => reports.find((row) => row.threadId === threadId && row.id === id) ?? null,
    link: async () => true,
    supersede: async (_threadId, id, supersededById) => { const row = reports.find((item) => item.id === id); if (row) row.supersededById = supersededById; },
  });
  /** What the agent's request_customer_report_input call does. */
  const agentAsks = (start: CustomerReportIntakeStart, engineerMessages: string[]) => service.start(THREAD, { start, timeZone: "Asia/Jakarta", engineerMessages });
  return { service, reports, agentAsks };
}

interface ThreadProps { service: CustomerReportIntakeService; busy: boolean; sent: string[]; initial?: string[]; threadId?: string }

/** An Incident thread: the chat shows what was sent, the composer shows the open question. */
function ThreadContent({ service, busy, sent, initial = [], threadId = THREAD }: ThreadProps) {
  const client = useMemo(() => ({
    latest: (threadId: string) => service.latest(threadId),
    answer: (input: Parameters<CustomerReportIntakeService["answer"]>[0]) => service.answer(input, "wira"),
    dismiss: (input: Parameters<CustomerReportIntakeService["dismiss"]>[0]) => service.dismiss(input),
  }), [service]);
  const [messages, setMessages] = useState<string[]>(initial);
  const [prompt, setPrompt] = useState("");
  const intake = useCustomerReportIntake({ client, threadId, busy, send: (text) => { sent.push(text); setMessages((previous) => [...previous, text]); } });
  return (
    <CustomerReportIntakeChatContext.Provider value={intake.chat}>
      {messages.map((text, index) => <ChatBubble key={index} msg={{ kind: "user", text } as ChatMessage} providerKey="openai" />)}
      <Composer
        prompt={prompt}
        onPromptChange={setPrompt}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        isProcessing={busy}
        isBlocked={false}
        isArchived={false}
        composerImages={[]}
        onRemoveImage={vi.fn()}
        onPickImages={vi.fn()}
        onPickFiles={vi.fn()}
        onImageFilesSelected={vi.fn()}
        onPaste={vi.fn()}
        imageInputRef={React.createRef<HTMLInputElement>()}
        fileInputRef={React.createRef<HTMLInputElement>()}
        selectedProviderKey={null}
        selectedModelId=""
        onSelectProvider={vi.fn()}
        onSelectModel={vi.fn()}
        configuredProviderKeys={[]}
        providerConfigs={{}}
        selectedModelCapability={undefined}
        thinkingEnabled={false}
        onThinkingToggle={vi.fn()}
        customerReportIntake={intake.composer}
      />
    </CustomerReportIntakeChatContext.Provider>
  );
}

function Thread(props: ThreadProps) {
  const [queryClient] = useState(() => new QueryClient());
  return <QueryClientProvider client={queryClient}><ThreadContent {...props} /></QueryClientProvider>;
}

/** A step the test lets finish. */
function gate() {
  let open = () => {};
  const done = new Promise<void>((resolve) => { open = resolve; });
  return { done, open };
}

const panel = () => screen.queryByRole("region", { name: `${K}.title` });
/** The open question, read inside the panel: the timeline repeats answered questions. */
const asked = (key: string) => waitFor(() => within(screen.getByRole("region", { name: `${K}.title` })).getByText(key));
/** An option button; its name also carries the number key that picks it. */
const option = (label: string) => within(panel() as HTMLElement).getByRole("button", { name: new RegExp(`^${label.replace(/\./g, "\\.")}`) });
const answerBox = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const answered = (text: string) => parseCustomerReportAnswerMessage(text)?.header;

describe("customer report question in the composer", () => {
  it("never carries an open question into another incident", async () => {
    const { service, agentAsks } = intakeService();
    const start = { origin: "customer" as const, extracted: [{ field: "channel" as const, value: "email" as const, quote: "by email" }] };
    await agentAsks(start, ["First incident"]);
    await service.start("thread-2", { start, timeZone: "Asia/Jakarta", engineerMessages: ["Second incident"] });
    const sent: string[] = [];
    const view = render(<Thread service={service} busy={false} sent={sent} />);
    expect(await asked(`${K}.questions.channel`)).toBeTruthy();
    const latestImplementation = service.latest.bind(service);
    const latest = vi.spyOn(service, "latest");
    const secondThread = gate();
    latest.mockImplementation(async (threadId) => {
      if (threadId === "thread-2") await secondThread.done;
      return latestImplementation(threadId);
    });

    view.rerender(<Thread service={service} busy={false} sent={sent} threadId="thread-2" />);

    expect(panel()).toBeNull();
    secondThread.open();
  });

  it("opens after the agent's reply, and a picked option is saved and sent to the agent", async () => {
    const { service, agentAsks } = intakeService();
    await agentAsks({ origin: "customer", extracted: [{ field: "channel", value: "email", quote: "by email" }] }, ["We just got a customer report by email: the service desk keeps loading."]);
    const sent: string[] = [];
    const view = render(<Thread service={service} busy sent={sent} />);
    expect(panel()).toBeNull();

    view.rerender(<Thread service={service} busy={false} sent={sent} />);
    expect(await asked(`${K}.questions.sender`)).toBeTruthy();
    fireEvent.click(option(`${K}.options.notSure`));

    await waitFor(() => { expect(sent).toHaveLength(1); });
    expect(answered(sent[0])).toMatchObject({ field: "sender", answer: `${K}.options.notSure`, next: "subject" });
    expect((await service.latest(THREAD))?.answers.sender).toBeNull();
    expect(await asked(`${K}.questions.subject`)).toBeTruthy();
    expect(screen.queryByText(/\[customer-report-answer\]/)).toBeNull();
  });

  it("takes a typed answer, and refuses a received time in the future without saving it", async () => {
    const { service, agentAsks } = intakeService();
    await agentAsks({ origin: "customer", extracted: [{ field: "sender", value: "Rina", quote: "Rina from Acme" }, { field: "channel", value: "phone", quote: "called" }] }, ["Rina from Acme called, she cannot log in."]);
    const sent: string[] = [];
    render(<Thread service={service} busy={false} sent={sent} />);
    expect(await asked(`${K}.questions.receivedAtPhone`)).toBeTruthy();

    fireEvent.change(answerBox(), { target: { value: "09:30" } });
    fireEvent.keyDown(answerBox(), { key: "Enter" });
    expect((await screen.findByRole("alert")).textContent).toBe(`${K}.errors.future`);
    expect(sent).toEqual([]);

    fireEvent.change(answerBox(), { target: { value: "08:15" } });
    fireEvent.keyDown(answerBox(), { key: "Enter" });
    await waitFor(() => { expect(sent).toHaveLength(1); });
    expect((await service.latest(THREAD))?.answers.receivedAt).toBe("2026-10-17T08:15:00+07:00");
  });

  it("keeps the typed prompt when the last question is answered", async () => {
    const { service, agentAsks } = intakeService();
    await agentAsks({ origin: "customer", extracted: [
      { field: "channel", value: "email", quote: "by email" },
      { field: "sender", value: "Rina", quote: "Rina" },
      { field: "subject", value: "VPN", quote: "VPN" },
      { field: "receivedAt", value: "2026-10-17T08:15:00+07:00", quote: "08:15" },
    ] }, ["Rina reports by email: VPN at 08:15."]);
    const sent: string[] = [];
    const view = render(<Thread service={service} busy sent={sent} />);
    fireEvent.change(answerBox(), { target: { value: "Keep my incident draft" } });
    view.rerender(<Thread service={service} busy={false} sent={sent} />);
    expect(await asked(`${K}.questions.subject`)).toBeTruthy();
    fireEvent.change(answerBox(), { target: { value: "VPN outage" } });
    fireEvent.keyDown(answerBox(), { key: "Enter" });
    await waitFor(() => { expect(sent).toHaveLength(1); });
    expect(await asked(`${K}.questions.reportText`)).toBeTruthy();
    fireEvent.change(answerBox(), { target: { value: "The VPN drops every morning." } });
    fireEvent.keyDown(answerBox(), { key: "Enter" });
    await waitFor(() => { expect(sent).toHaveLength(2); });
    expect(panel()).toBeNull();
    expect(answerBox().value).toBe("Keep my incident draft");
  });

  it("ignores digit keys while an answer is submitting", async () => {
    const { service, agentAsks } = intakeService();
    await agentAsks({ origin: "customer", extracted: [{ field: "channel", value: "email", quote: "by email" }] }, ["A customer report by email."]);
    const sent: string[] = [];
    const saving = gate();
    const answer = service.answer.bind(service);
    vi.spyOn(service, "answer").mockImplementation(async (...args) => {
      await saving.done;
      return answer(...args);
    });
    render(<Thread service={service} busy={false} sent={sent} />);
    expect(await asked(`${K}.questions.sender`)).toBeTruthy();
    fireEvent.keyDown(document, { key: "1" });
    await waitFor(() => { expect((option(`${K}.options.notSure`) as HTMLButtonElement).disabled).toBe(true); });
    fireEvent.keyDown(document, { key: "1" });
    saving.open();

    expect(await asked(`${K}.questions.subject`)).toBeTruthy();
    expect(sent.map((text) => answered(text)?.field)).toEqual(["sender"]);
  });

  it("closes a new report for good when the engineer dismisses it", async () => {
    const { service, agentAsks } = intakeService();
    await agentAsks({ origin: "customer" }, ["A customer complained the VPN keeps dropping."]);
    const sent: string[] = [];
    render(<Thread service={service} busy={false} sent={sent} />);
    expect(await asked(`${K}.questions.channel`)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: `${K}.dismiss` }));
    await waitFor(() => { expect(sent).toHaveLength(1); });
    expect(parseCustomerReportDismissMessage(sent[0])).not.toBeNull();
    expect((await service.latest(THREAD))?.status).toBe("dismissed");
    expect(panel()).toBeNull();
    expect(screen.getByText(`${K}.dismissed`)).toBeTruthy();
  });

  it("changes one earlier answer from its row; closing the change keeps the open question", async () => {
    const { service, agentAsks } = intakeService();
    await agentAsks({ origin: "customer", extracted: [{ field: "channel", value: "email", quote: "by email" }] }, ["We just got a customer report by email: the service desk keeps loading."]);
    const sent: string[] = [];
    render(<Thread service={service} busy={false} sent={sent} />);
    await asked(`${K}.questions.sender`);
    fireEvent.change(answerBox(), { target: { value: "Dewi" } });
    fireEvent.click(screen.getByRole("button", { name: `${K}.submit` }));
    await asked(`${K}.questions.subject`);

    fireEvent.click(screen.getByRole("button", { name: `${K}.changeAnswer` }));
    expect(await asked(`${K}.questions.sender`)).toBeTruthy();
    expect(answerBox().value).toBe("Dewi");
    fireEvent.click(screen.getByRole("button", { name: `${K}.cancelChange` }));
    expect(await asked(`${K}.questions.subject`)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: `${K}.changeAnswer` }));
    await asked(`${K}.questions.sender`);
    fireEvent.change(answerBox(), { target: { value: "Sari" } });
    fireEvent.click(screen.getByRole("button", { name: `${K}.update` }));
    await waitFor(() => { expect(sent).toHaveLength(2); });
    expect(answered(sent[1])).toMatchObject({ field: "sender", answer: "Sari", edit: true, next: "subject" });
    expect(await asked(`${K}.questions.subject`)).toBeTruthy();
  });
});

describe("a forwarded email that gives every value", () => {
  it("only asks to save it, then saves the customer's words", async () => {
    const { service, agentAsks, reports } = intakeService();
    const body = "Hi team, our service desk page keeps loading and then times out.";
    await agentAsks({ origin: "customer", extracted: [
      { field: "channel", value: "email", quote: "forwarded customer email" },
      { field: "sender", value: "Rina from Acme", quote: "From: Rina from Acme" },
      { field: "subject", value: "Service desk timeout", quote: "Subject: Service desk timeout" },
      { field: "receivedAt", value: "2026-10-17T08:15:00+08:00", quote: "08:15 WITA (UTC+08:00)" },
      { field: "reportText", value: body, quote: body },
    ] }, [`Please collect this forwarded customer email.\nFrom: Rina from Acme\nSubject: Service desk timeout\nDate: 17 October 2026, 08:15 WITA (UTC+08:00)\n\n${body}`]);
    const sent: string[] = [];
    render(<Thread service={service} busy={false} sent={sent} />);
    await asked(`${K}.questions.confirm`);
    fireEvent.click(option(`${K}.options.save`));

    await waitFor(() => { expect(sent).toHaveLength(1); });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ sender: "Rina from Acme", subject: "Service desk timeout", reportText: body });
    expect(answered(sent[0])).toMatchObject({ field: "confirm", next: null, customerReportId: reports[0].id });
  });
});

describe("a saved customer report in the chat", () => {
  async function savedWithoutSource() {
    const { service, agentAsks, reports } = intakeService();
    const started = await agentAsks({ origin: "customer", extracted: [{ field: "channel", value: "whatsapp", quote: "barusan WA" }] }, ["Klien barusan WA, katanya VPN putus."]);
    const intakeId = started.intake.id;
    await service.answer({ threadId: THREAD, intakeId, clientRequestId: crypto.randomUUID(), answer: { field: "sender", value: null } }, "wira");
    await service.answer({ threadId: THREAD, intakeId, clientRequestId: crypto.randomUUID(), answer: { field: "receivedAt", value: null } }, "wira");
    const done = await service.answer({ threadId: THREAD, intakeId, clientRequestId: crypto.randomUUID(), answer: { field: "reportText", value: "VPN putus terus dari pagi." } }, "wira");
    const message = `[customer-report-answer]${JSON.stringify({ intakeId, field: "reportText", answer: "VPN putus terus dari pagi.", next: null, customerReportId: done.report?.id })}\n${formatCustomerReportMessage(done.report as CustomerReport)}`;
    return { service, reports, message };
  }

  it("lets the engineer change one answer from the card, which saves a corrected report", async () => {
    const { service, reports, message } = await savedWithoutSource();
    const sent: string[] = [];
    render(<Thread service={service} busy={false} sent={sent} initial={[message]} />);
    fireEvent.click(await screen.findByRole("button", { name: `${K}.edit` }));
    expect(await asked(`${K}.questions.fix`)).toBeTruthy();
    fireEvent.click(option(`${K}.fields.sender`));
    await asked(`${K}.questions.sender`);
    fireEvent.change(answerBox(), { target: { value: "Pak Budi" } });
    fireEvent.click(screen.getByRole("button", { name: `${K}.update` }));

    await waitFor(() => { expect(sent).toHaveLength(1); });
    expect(reports).toHaveLength(2);
    expect(reports[0].supersededById).toBe(reports[1].id);
    expect(reports[1]).toMatchObject({ sender: "Pak Budi", reportText: "VPN putus terus dari pagi." });
    expect(answered(sent[0])).toMatchObject({ field: "sender", edit: true, customerReportId: reports[1].id });
    await waitFor(() => { expect(screen.getByText(`${K}.fromSender · ${K}.receivedNotProvided`)).toBeTruthy(); });
  });
});
