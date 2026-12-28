// i18n-ignore-file -- scripted demo content for product tour preview
import { Fragment, useState } from "react";
import { Download, GripVertical, History, Play, SquarePen, Trash2 } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import { PageShell } from "../../investigation/incidents/IncidentChrome";
import { getTourActionMeta, TourActionTypeGrid, TourField } from "./TourPreviewShell";

type ActionType = Parameters<typeof getTourActionMeta>[0];

const DEMO_ACTIONS: ReadonlyArray<{ id: string; type: ActionType; title: string; summary: string }> = [
  {
    id: "act-1",
    type: "shell",
    title: "Capture active HTTPS sessions",
    summary: "ss -tpn | grep ':443' | head -20 · 1 param",
  },
  {
    id: "act-2",
    type: "http",
    title: "Fetch asset inventory metadata",
    summary: "GET https://inventory.internal/api/assets/{{host}}",
  },
  {
    id: "act-3",
    type: "llm",
    title: "Summarize the findings",
    summary: "openai/gpt-4.1 · OpenAI",
  },
  {
    id: "act-4",
    type: "external_source",
    title: "Search related production errors",
    summary: 'No source selected · environment:prod host:{{host}} level:error "db-prod-03"',
  },
];

const FIELD_LABEL_KEYS: Record<ActionType, string> = {
  shell: "common.tourRunbooksPreview.command",
  llm: "common.tourRunbooksPreview.prompt",
  http: "",
  external_source: "common.tourRunbooksPreview.query",
};

export default function TourRunbooksPreview() {
  const { t } = useTranslation();
  const [expandedId, setExpandedId] = useState<string | null>(null);

  return (
    <PageShell>
      <div className="flex flex-1 flex-col overflow-hidden">
        <div
          data-tour="runbooks-editor-header"
          className="bs-page-header flex min-h-[3.25rem] shrink-0 items-center gap-2 border-b border-border px-4 py-2"
        >
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Investigate suspicious egress from db-prod-03</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              Collect host evidence, check asset inventory, and summarize likely root cause.
            </div>
          </div>
          <span className="shrink-0 text-xs text-muted-foreground">{DEMO_ACTIONS.length} actions</span>
          <span className="hidden shrink-0 text-[11px] text-muted-foreground lg:block">
            {t("common.tourRunbooksPreview.autoSavesOnBlurDone")}
          </span>
          <button
            data-tour="runbooks-history-btn"
            className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border hover:bg-muted transition-colors"
          >
            <History size={13} />
          </button>
          <button
            data-tour="runbooks-run-btn"
            className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            <Play size={13} />
          </button>
          <button
            className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground"
          >
            <Trash2 size={13} />
          </button>
          <button
            data-tour="runbooks-import-btn"
            className="flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs hover:bg-muted transition-colors"
          >
            <Download size={12} />
            {t("common.actions.import")}
          </button>
          <button
            data-tour="runbooks-new-btn"
            className="flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs hover:bg-muted transition-colors"
          >
            <SquarePen size={12} />
            {t("common.actions.new")}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-6">
          <div data-tour="runbooks-actions-list" className="max-w-2xl">
            {DEMO_ACTIONS.map((action, index) => {
              const isExpanded = expandedId === action.id;
              const { label, icon: Icon } = getTourActionMeta(action.type);
              if (isExpanded) {
                const labelKey = FIELD_LABEL_KEYS[action.type];
                const fieldLabel = labelKey.length > 0 ? t(labelKey) : "URL";
                return (
                  <div
                    key={action.id}
                    data-tour="runbooks-action-card"
                    className="rounded-xl border border-primary/40 bg-card px-4 py-4 space-y-3 shadow-sm"
                  >
                    <TourActionTypeGrid selected={action.type} dataTour="runbooks-action-types" compact />
                    <TourField label={t("common.tourRunbooksPreview.title")} value={action.title} muted />
                    <div>
                      <label
                        className="mb-1.5 block text-[10px] font-medium uppercase tracking-wide text-muted-foreground"
                      >
                        {fieldLabel}
                      </label>
                      <div
                        className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground font-mono"
                      >
                        {action.summary}
                      </div>
                    </div>
                    <div className="flex justify-end pt-1">
                      <button
                        onClick={() => {
                          setExpandedId(null);
                        }}
                        className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted transition-colors"
                      >
                        {t("common.actions.done")}
                      </button>
                    </div>
                  </div>
                );
              }
              return (
                <Fragment key={action.id}>
                  <div
                    data-tour={index === 0 ? "runbooks-first-action" : undefined}
                    onClick={() => {
                      setExpandedId(action.id);
                    }}
                    className="group flex cursor-pointer items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 transition-all select-none hover:border-border/80 hover:bg-card/80"
                  >
                    <GripVertical
                      size={14}
                      className="shrink-0 text-muted-foreground/20 group-hover:text-muted-foreground/40 transition-colors"
                    />
                    <span
                      className="w-4 shrink-0 text-center text-[10px] font-mono text-muted-foreground/40 tabular-nums"
                    >
                      {index + 1}
                    </span>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium">{action.title}</span>
                        <span
                          className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                        >
                          <Icon size={9} />
                          {label}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">{action.summary}</p>
                    </div>
                  </div>
                  {index < DEMO_ACTIONS.length - 1 && (
                    <div className="flex justify-center py-1">
                      <svg width="14" height="14" viewBox="0 0 14 14" className="text-muted-foreground/20">
                        <path
                          d="M7 2v8M4 7l3 3 3-3"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </div>
                  )}
                </Fragment>
              );
            })}
          </div>
        </div>
      </div>
    </PageShell>
  );
}
