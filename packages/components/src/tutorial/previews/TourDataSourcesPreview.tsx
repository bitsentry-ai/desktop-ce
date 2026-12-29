// i18n-ignore-file -- scripted demo content for product tour preview
import { Check, DatabaseZap, Play } from "lucide-react";
import { cn } from "../../lib/utils";
import { PageShell } from "../../investigation/incidents/IncidentChrome";
import { TourActionTypeGrid, TourField } from "./TourPreviewShell";

const PROVIDER_CARDS = ["GitHub Issues", "Error Events", "Alert Index"];

export default function TourDataSourcesPreview() {
  return (
    <PageShell>
      <main className="flex-1 overflow-y-auto">
        <div className="grid min-h-full grid-cols-1 lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1fr)]">
          <section className="border-b border-border px-6 py-6 lg:border-b-0 lg:border-r">
            <div className="mb-4 flex items-start justify-between gap-4">
              <div>
                <h1 className="text-lg font-semibold text-foreground">Connectors</h1>
                <p className="text-sm text-muted-foreground">Connect telemetry providers that Runbooks can query.</p>
              </div>
              <button
                data-tour="data-sources-add-source"
                className="rounded-md border border-border px-3 py-1.5 text-xs font-medium"
              >
                Install connector
              </button>
            </div>

            <div className="rounded-lg border border-border bg-card p-4 shadow-sm">
              <div className="mb-4">
                <h2 className="text-sm font-semibold text-foreground">Connect External Source</h2>
                <p className="text-xs text-muted-foreground">Credentials stay local to the desktop app.</p>
              </div>
              <div data-tour="data-sources-provider-picker" className="space-y-2">
                <label className="text-sm text-muted-foreground">Source Type</label>
                <div className="grid grid-cols-3 gap-2">
                  {PROVIDER_CARDS.map((provider) => {
                    const selected = provider === "GitHub Issues";
                    return (
                      <button
                        key={provider}
                        className={cn(
                          "flex flex-col items-center gap-2 rounded-lg border p-3 text-sm transition-colors",
                          selected ? "border-primary bg-primary/10 ring-1 ring-primary" : "border-border bg-card",
                        )}
                      >
                        <DatabaseZap size={26} className={selected ? "text-primary" : "text-muted-foreground"} />
                        <span className="font-medium">{provider}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div data-tour="data-sources-credentials" className="mt-4 space-y-3">
                <TourField label="Name" value="Production GitHub Issues" />
                <TourField label="Auth Token" type="password" value="saved-secret" />
                <div className="grid gap-3 md:grid-cols-2">
                  <TourField label="Organization" value="bitsentry-ai" />
                  <TourField label="Repositories" value="monorepo, runbooks" />
                </div>
                <div className="flex justify-end">
                  <button className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground">
                    Connect Source
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section className="px-6 py-6">
            <div className="mb-4 flex items-center justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-foreground">Runbook Action</h2>
                <p className="text-sm text-muted-foreground">
                  Reference the connected source from an External Source action.
                </p>
              </div>
              <button className="flex size-8 items-center justify-center rounded-md bg-primary text-primary-foreground">
                <Play size={14} />
              </button>
            </div>

            <div className="rounded-xl border border-primary/40 bg-card px-4 py-4 shadow-sm">
              <TourActionTypeGrid selected="external_source" dataTour="data-sources-runbook-action-type" />
              <div className="mt-4 space-y-4">
                <TourField label="Title" value="Search production errors for the host" muted />
                <label data-tour="data-sources-runbook-selector" className="block space-y-1.5">
                  <span className="block text-[10px] font-medium uppercase text-muted-foreground">External Source</span>
                  <select className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs">
                    <option>Production GitHub Issues (github)</option>
                  </select>
                  <p className="text-[11px] text-muted-foreground">Connected sources from Settings appear here.</p>
                </label>
                <TourField
                  dataTour="data-sources-runbook-query"
                  label="Query"
                  value={"environment:${globals.environment} host:{{host}} level:error"}
                  muted
                  mono
                  help={
                    <p className="text-[11px] text-muted-foreground">
                      Mix Global Variables with runtime parameters to reuse the same Runbook across environments and
                      hosts.
                    </p>
                  }
                />
              </div>
              <div className="mt-4 flex justify-end">
                <button
                  className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
                >
                  <Check size={11} />
                  Done
                </button>
              </div>
            </div>
          </section>
        </div>
      </main>
    </PageShell>
  );
}
