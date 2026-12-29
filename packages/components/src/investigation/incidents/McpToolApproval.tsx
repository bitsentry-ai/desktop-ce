import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ShieldIcon } from "lucide-react";
import { z } from "zod";
import { mcpToolRiskLevelSchema, type McpToolRiskLevel } from "@bitsentry-ce/core/features/mcp";
import { jsonObjectSchema } from "@bitsentry-ce/core/shared/json";
import { useTranslation } from "@bitsentry-ce/i18n";
import { baseToolName } from "../../chat/toolPresentation";
import type { ChatMessage } from "../../chat/types";
import { markHiddenCharacters } from "../../lib/mark-hidden-characters";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";

const approvalSchema = z.object({ status: z.literal("waiting_for_approval"), approvalId: z.string().min(1), serverName: z.string().min(1), toolName: z.string().min(1), riskLevel: mcpToolRiskLevelSchema.optional(), arguments: jsonObjectSchema.optional(), reason: z.string().optional() });
type ApprovalRequest = z.infer<typeof approvalSchema>;
interface McpToolApprovalDecision { approvalId: string; approved: boolean }
/** Props for {@link McpToolApproval}. */
export interface McpToolApprovalProps {
  message: ChatMessage | undefined;
  onDecide: (decision: McpToolApprovalDecision) => Promise<{ output?: string; error?: string } | undefined>;
  onDecided?: (text: string) => void;
}
const RISK_KEY: Record<McpToolRiskLevel, string> = { read: "incidents.mcpApproval.riskRead", write: "incidents.mcpApproval.riskWrite", unknown: "incidents.mcpApproval.riskUnknown" };

function readRequests(message: ChatMessage | undefined): ApprovalRequest[] {
  if (message?.kind !== "agent") return [];
  const byId = new Map<string, ApprovalRequest>();
  for (const call of message.toolCalls) {
    if (baseToolName(call.toolName) !== "invoke_mcp_tool" || !call.output?.includes("waiting_for_approval")) continue;
    try { const p = approvalSchema.safeParse(JSON.parse(call.output)); if (p.success) byId.set(p.data.approvalId, p.data); } catch { continue; }
  }
  return [...byId.values()];
}
/** True while the message holds an external MCP tool call that waits for the engineer. */
export function hasMcpToolApproval(message: ChatMessage | undefined): boolean {
  return readRequests(message).length > 0;
}
function ApprovalCard({ req, onDecide, onSettled }: { req: ApprovalRequest; onDecide: McpToolApprovalProps["onDecide"]; onSettled: (id: string, text: string | null) => void }) {
  const { t } = useTranslation();
  const safe = markHiddenCharacters(req);
  const risk = req.riskLevel ?? "unknown";
  const heading = t("incidents.mcpApproval.title", { server: safe.serverName, tool: safe.toolName });
  const dec = useMutation({
    mutationFn: async (approved: boolean) => {
      const result = await onDecide({ approvalId: req.approvalId, approved });
      if (!approved) return "incidents.mcpApproval.deniedMessage";
      return result?.error === undefined ? "incidents.mcpApproval.approvedMessage" : "incidents.mcpApproval.failedMessage";
    },
    onSuccess: (messageKey) => { onSettled(req.approvalId, t(messageKey, { server: safe.serverName, tool: safe.toolName })); },
    onError: () => { onSettled(req.approvalId, null); },
  });
  return (
    <section aria-label={heading} className="mx-auto mb-2 w-full max-w-[800px] space-y-2.5 rounded-lg border border-border bg-card p-3">
      <div className="flex items-start gap-2.5"><span aria-hidden="true" className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-[hsl(var(--warning)/0.12)] text-[hsl(var(--warning-text))]"><ShieldIcon className="size-4" /></span><div className="min-w-0 flex-1 space-y-1"><div className="flex flex-wrap items-center gap-2"><h3 className="break-all text-sm font-semibold">{heading}</h3><Badge variant={risk === "read" ? "secondary" : "warning"}>{t(RISK_KEY[risk])}</Badge></div><p className="text-sm text-muted-foreground">{safe.reason ?? t("incidents.mcpApproval.reason")}</p></div></div>
      <div className="space-y-1"><p className="text-xs font-medium text-muted-foreground">{t("incidents.mcpApproval.arguments")}</p><pre className="max-h-[30vh] overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/60 p-2.5 font-mono text-xs">{JSON.stringify(safe.arguments ?? {}, null, 2)}</pre></div>
      {dec.isError && <p role="alert" className="text-sm text-destructive">{t("incidents.mcpApproval.failed")}</p>}
      {!dec.isError && <div className="flex gap-2"><Button type="button" disabled={dec.isPending} onClick={() => { dec.mutate(true); }}>{t("incidents.mcpApproval.approve")}</Button><Button type="button" variant="outline" disabled={dec.isPending} onClick={() => { dec.mutate(false); }}>{t("common.incidents.deny")}</Button></div>}
    </section>
  );
}
/** Asks before executing an external MCP tool call that requires engineer approval. */
export function McpToolApproval({ message, onDecide, onDecided }: McpToolApprovalProps) {
  const settled = useRef(new Map<string, string | null>());
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const requests = readRequests(message);
  const pending = requests.filter((req) => !answered.has(req.approvalId));
  if (pending.length === 0) return null;
  return (
    <div className="max-h-[55vh] overflow-y-auto">
      {pending.map((req) => (
        <ApprovalCard
          key={req.approvalId}
          req={req}
          onDecide={onDecide}
          onSettled={(id, text) => {
            settled.current.set(id, text);
            if (text !== null) setAnswered((prev) => new Set(prev).add(id));
            const texts = [...settled.current.values()].filter((value) => value !== null);
            if (texts.length > 0 && requests.every((other) => settled.current.has(other.approvalId))) onDecided?.(texts.join("\n"));
          }}
        />
      ))}
    </div>
  );
}
