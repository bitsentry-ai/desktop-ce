// i18n-ignore-file -- scripted demo content for product tour preview
import { Check, DatabaseZap, Download } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import { cn } from "../../lib/utils";
import { PageShell } from "../../investigation/incidents/IncidentChrome";
import { TourField, TourStepTypeChoices } from "./TourPreviewShell";

const DEMO_CONNECTORS = ["Sentry", "GitHub", "Wazuh"];

export default function TourDataSourcesPreview() {
  const { t } = useTranslation();
  return (
    <PageShell>
      <main className="flex-1 overflow-y-auto">
        <div className="grid min-h-full grid-cols-1 lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1fr)]">
          <section className="border-b border-border px-6 py-6 lg:border-b-0 lg:border-r">
            <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
              <div>
                <h1 className="text-lg font-semibold text-foreground">{t("common.dataSourcesManager.externalSources")}</h1>
                <p className="text-sm text-muted-foreground">{t("common.dataSourcesManager.connectExternalServicesToFeed")}</p>
              </div>
              <div className="flex items-center gap-2">
                <button data-tour="data-sources-install-connector" className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium">
                  <Download size={13} />
                  {t("common.dataSourcesManager.installConnector")}
                </button>
                <button data-tour="data-sources-add-source" className="rounded-md border border-border px-3 py-1.5 text-xs font-medium">
                  {t("common.dataSourcesManager.addExternalSource")}
                </button>
              </div>
            </div>

            <div className="rounded-lg border border-border bg-card p-4 shadow-sm">
              <div className="mb-4">
                <h2 className="text-sm font-semibold text-foreground">{t("common.dataSourcesManager.connectExternalSource")}</h2>
                <p className="text-xs text-muted-foreground">{t("common.dataSourcesManager.connectAnErrorTrackingConnector")}</p>
              </div>
              <div data-tour="data-sources-provider-picker" className="space-y-2">
                <label className="text-sm text-muted-foreground">{t("common.dataSourcesManager.sourceType")}</label>
                <div className="grid grid-cols-3 gap-2">
                  {DEMO_CONNECTORS.map((connector, index) => {
                    const selected = index === 0;
                    return (
                      <button
                        key={connector}
                        className={cn(
                          "flex flex-col items-center gap-2 rounded-lg border p-3 text-sm transition-colors",
                          selected ? "border-primary bg-primary/10 ring-1 ring-primary" : "border-border bg-card",
                        )}
                      >
                        <DatabaseZap size={26} className={selected ? "text-primary" : "text-muted-foreground"} />
                        <span className="font-medium">{connector}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div data-tour="data-sources-credentials" className="mt-4 space-y-3">
                <TourField label={t("common.dataSourcesManager.labelName")} value="Production Sentry" />
                <TourField label="Sentry auth token" type="password" value="saved-secret" />
                <TourField label="Organization slug" value="acme" />
                <div className="flex justify-end">
                  <button className="rounded-md border border-border px-3 py-1.5 text-xs font-medium">
                    {t("common.dataSourcesManager.saveSource")}
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section className="px-6 py-6">
            <h2 className="mb-4 text-lg font-semibold text-foreground">Search production errors for the host</h2>
            <div className="rounded-xl border border-primary/40 bg-card px-4 py-4 shadow-sm">
              <TourStepTypeChoices selected="external_source" dataTour="data-sources-runbook-action-type" />
              <div className="mt-4 space-y-4">
                <label data-tour="data-sources-runbook-selector" className="block space-y-1.5">
                  <span className="block text-[10px] font-medium uppercase text-muted-foreground">{t("runbooks.runbook.externalSource")}</span>
                  <select className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs">
                    <option>Production Sentry</option>
                  </select>
                </label>
                <TourField
                  dataTour="data-sources-runbook-query"
                  label={t("runbooks.runbook.query")}
                  value={"environment:${globals.environment} host:{{host}} level:error"}
                  muted
                  mono
                />
              </div>
              <div className="mt-4 flex justify-end">
                <button
                  className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
                >
                  <Check size={11} />
                  {t("common.actions.done")}
                </button>
              </div>
            </div>
          </section>
        </div>
      </main>
    </PageShell>
  );
}
