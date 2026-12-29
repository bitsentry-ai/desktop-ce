import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { useTranslation } from "@bitsentry-ce/i18n";
import type { ChatMessage } from "../../chat/types";
import { markHiddenCharacters } from "../../lib/mark-hidden-characters";
import { CE_QUERY_KEY_PREFIX } from "../../services/ceQueryKeyPrefix";
import { useBitsentryServices } from "../../services/context";
import type { RunbookRecord } from "../../services/contracts";
import { Button } from "../../ui/button";
import { StepList } from "../KnowledgeExecutionPanel";

const runRequestSchema = z.object({
  status: z.literal("waiting_for_approval"),
  approvalId: z.string(),
  runbookId: z.string(),
  runbookTitle: z.string(),
  revisionNumber: z.number(),
  parameterValues: z.record(z.string(), z.string()),
});
type RunRequest = z.infer<typeof runRequestSchema>;

/** The runs the latest reply waits on. A later message replaces the question, so an old request is never offered. */
function readRunRequests(message: ChatMessage | undefined): RunRequest[] {
  if (message?.kind !== "agent") return [];
  const requests = message.toolCalls.flatMap((call) => {
    if (call.toolName !== "execute_runbook" || call.output?.includes("waiting_for_approval") !== true) return [];
    return runRequestSchema.safeParse(JSON.parse(call.output)).data ?? [];
  });
  return [...new Map(requests.map((request) => [request.approvalId, request])).values()];
}

/** True while the message holds a runbook run that waits for the engineer. */
export function hasRunbookRunApproval(message: ChatMessage | undefined): boolean {
  return readRunRequests(message).length > 0;
}

/** Everything the step does. Header and login values stay hidden, because they often hold a credential. A login's placeholders show, because their values decide where the saved login goes. */
function withFullDetail(action: RunbookRecord["actions"][number], loginLabel: string): RunbookRecord["actions"][number] {
  const loginFields = [...(action.connectorAuth ?? "").matchAll(/"([^"]+)"\s*:\s*("(?:[^"\\]|\\.)*"|[^",]*)/g)]
    .map(([, key, value]) => `${key} = ${value.match(/\{\{[^{}]*\}\}|\$\{[^{}]*\}/g)?.join(" ") ?? "••••••"}`);
  const login = loginFields.length > 0 && `${loginLabel}: ${loginFields.join(", ")}`;
  const headers = action.headers?.map((header) => `${header.key}: ••••••`) ?? [];
  const target = [action.method, action.url, action.connectorId, action.connectorActionId].filter(Boolean).join(" ");
  return { ...action, command: [action.command, target, login, ...headers, action.body, action.connectorInput, action.query, action.prompt].filter(Boolean).join("\n") };
}

function RunRequestCard({ request, onDecided }: { request: RunRequest; onDecided: (text: string) => void }) {
  const { t } = useTranslation();
  const { agent, runbooks } = useBitsentryServices();
  const shown = markHiddenCharacters(request);
  const title = shown.runbookTitle;
  const saved = useQuery({ queryKey: [CE_QUERY_KEY_PREFIX, "run-approval", request.approvalId], queryFn: () => runbooks.get(request.runbookId) });
  const decision = useMutation({
    mutationFn: async (approved: boolean) => { await agent?.decideRunbookRun?.({ approvalId: request.approvalId, approved }); },
    onSuccess: (_result, approved) => {
      onDecided(t(approved ? "incidents.runApproval.approvedMessage" : "incidents.runApproval.deniedMessage", { title }));
    },
  });
  const heading = t("incidents.runApproval.title", { title });
  const sameRevision = saved.data?.revisionNumber === request.revisionNumber;
  return (
    <section aria-label={heading} className="mx-auto mb-2 w-full max-w-[800px] space-y-3 rounded-lg border border-border bg-card p-3">
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">{heading}</h3>
        <p className="text-sm text-muted-foreground">{t("incidents.runApproval.reason")}</p>
      </div>
      <div className="max-h-[30vh] space-y-3 overflow-y-auto">
        {Object.entries(shown.parameterValues).map(([key, value]) => <p key={key} className="break-all font-mono text-xs">{key} = {value}</p>)}
        {sameRevision && <StepList actions={saved.data?.actions.map((action) => withFullDetail(action, t("incidents.runApproval.authFields"))) ?? []} revision={request.revisionNumber} />}
      </div>
      {(decision.isError || (!saved.isPending && !sameRevision)) && <p role="alert" className="text-sm text-destructive">{t("incidents.runApproval.failed")}</p>}
      <div className="flex gap-2">
        <Button disabled={decision.isPending || !sameRevision} onClick={() => { decision.mutate(true); }}>{t("incidents.runApproval.approve")}</Button>
        <Button variant="outline" disabled={decision.isPending} onClick={() => { decision.mutate(false); }}>{t("common.incidents.deny")}</Button>
      </div>
    </section>
  );
}

/** Asks before each run that Safe Tools does not start by itself. The agent hears the answers once all of them are given. */
export function RunbookRunApproval({ message, onDecided }: { message: ChatMessage | undefined; onDecided: (text: string) => void }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const requests = readRunRequests(message);
  return (
    <div className="max-h-[55vh] overflow-y-auto">
      {requests.filter((request) => !(request.approvalId in answers)).map((request) => (
        <RunRequestCard
          key={request.approvalId}
          request={request}
          onDecided={(text) => {
            const given = { ...answers, [request.approvalId]: text };
            setAnswers(given);
            if (Object.keys(given).length === requests.length) onDecided(Object.values(given).join("\n"));
          }}
        />
      ))}
    </div>
  );
}
