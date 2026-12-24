import { AlertCircle, CheckCircle, Loader2 } from "@bitsentry-ce/components/icons";
import { cn } from "@bitsentry-ce/components/lib/utils";
import { Button } from "@bitsentry-ce/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bitsentry-ce/components/ui/dialog";
import type { RunbookExportArtifactV1, RunbookImportOptions, RunbookImportSummary } from "../services/contracts";
import { getCurrentLocale, useTranslation } from "@bitsentry-ce/i18n";

export type RunbookImportConflictPolicy = Extract<
  NonNullable<RunbookImportOptions["conflictPolicy"]>,
  "duplicate" | "skip"
>;

type ImportSummaryCount = "imported" | "skipped" | "failed";

type RunbookImportDialogProps = {
  open: boolean;
  artifact: RunbookExportArtifactV1 | null;
  conflictPolicy: RunbookImportConflictPolicy;
  includeGlobals: boolean;
  previewSummary: RunbookImportSummary | null;
  resultSummary: RunbookImportSummary | null;
  previewLoading: boolean;
  importLoading: boolean;
  errorMessage: string | null;
  onConflictPolicyChange: (policy: RunbookImportConflictPolicy) => void;
  onIncludeGlobalsChange: (nextValue: boolean) => void;
  onImport: () => void;
  onClose: () => void;
};

const CONFLICT_POLICIES: ReadonlyArray<{
  value: RunbookImportConflictPolicy;
  labelKey: string;
  descriptionKey: string;
}> = [
  {
    value: "duplicate",
    labelKey: "runbooks.runbookImportDialog.duplicate",
    descriptionKey: "runbooks.runbookImportDialog.createImportedCopies",
  },
  {
    value: "skip",
    labelKey: "runbooks.runbookImportDialog.skip",
    descriptionKey: "runbooks.runbookImportDialog.leaveConflictingRunbooks",
  },
];

const PRODUCT_LABELS = new Map<string, string>([
  ["bitsentry-desktop", "BitSentry Desktop"],
  ["dashboard", "Dashboard"],
]);

const SUMMARY_STATUS_META: Record<ImportSummaryCount, { previewKey: string; finalKey: string; cls: string }> = {
  imported: {
    previewKey: "runbooks.runbookImportDialog.willImport",
    finalKey: "runbooks.runbookImportDialog.imported",
    cls: "border-primary/30 bg-[hsl(var(--success)/0.12)] text-[hsl(var(--success-text))]",
  },
  skipped: {
    previewKey: "runbooks.runbookImportDialog.willSkip",
    finalKey: "runbooks.runbookImportDialog.skipped",
    cls: "border-border bg-muted text-muted-foreground",
  },
  failed: {
    previewKey: "runbooks.runbookImportDialog.willFail",
    finalKey: "runbooks.runbookImportDialog.failed",
    cls: "border-destructive/30 bg-destructive/10 text-destructive",
  },
};

function formatExportedAt(value: string | undefined, t: (key: string) => string): string {
  if (value === undefined || value.length === 0) return t("runbooks.runbookImportDialog.unknown");
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString(getCurrentLocale());
}

function ImportConflictPolicySection({
  artifact,
  conflictPolicy,
  includeGlobals,
  importLoading,
  onConflictPolicyChange,
  onIncludeGlobalsChange,
}: {
  artifact: RunbookExportArtifactV1 | null;
  conflictPolicy: RunbookImportConflictPolicy;
  includeGlobals: boolean;
  importLoading: boolean;
  onConflictPolicyChange: (policy: RunbookImportConflictPolicy) => void;
  onIncludeGlobalsChange: (nextValue: boolean) => void;
}) {
  const { t } = useTranslation();
  const globalsCount = artifact?.globals?.length ?? 0;
  const secureGlobalsNeedingValues =
    artifact?.globals?.filter((item) => item.secure === true && item.redacted === true).length ?? 0;

  return (
    <div className="rounded-lg border border-border p-4">
      <p className="text-xs uppercase tracking-wide text-muted-foreground">
        {t("runbooks.runbookImportDialog.conflictPolicy")}
      </p>
      <div className="mt-3 grid gap-2">
        {CONFLICT_POLICIES.map((policy) => {
          const selected = conflictPolicy === policy.value;
          return (
            <button
              key={policy.value}
              type="button"
              onClick={() => {
                onConflictPolicyChange(policy.value);
              }}
              className={cn(
                "rounded-lg border px-3 py-3 text-left transition-colors",
                selected ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40",
              )}
            >
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium">{t(policy.labelKey)}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{t(policy.descriptionKey)}</p>
                </div>
                <span
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-full border",
                    selected ? "border-primary bg-primary text-primary-foreground" : "border-border text-transparent",
                  )}
                >
                  •
                </span>
              </div>
            </button>
          );
        })}
      </div>
      {globalsCount > 0 && (
        <label className="mt-4 flex items-start gap-3 rounded-lg border border-border px-3 py-3 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={includeGlobals}
            onChange={(event) => {
              onIncludeGlobalsChange(event.target.checked);
            }}
            disabled={importLoading}
          />
          <span>
            {t("runbooks.runbookImportDialog.import")} {globalsCount} {t("runbooks.runbookImportDialog.globalVariable")}
            {globalsCount === 1 ? "" : "s"} {t("runbooks.runbookImportDialog.asWell")}
          </span>
        </label>
      )}
      {secureGlobalsNeedingValues > 0 && (
        <div className="mt-3 rounded-lg border border-border bg-muted/40 px-3 py-3 text-xs text-foreground">
          {secureGlobalsNeedingValues} {t("runbooks.runbookImportDialog.secureGlobal")}
          {secureGlobalsNeedingValues === 1 ? "" : "s"}{" "}
          {t("runbooks.runbookImportDialog.willBeImportedWithoutOriginal")}
        </div>
      )}
    </div>
  );
}

function ImportSummarySection({
  summary,
  isResult,
  previewLoading,
  errorMessage,
}: {
  summary: RunbookImportSummary | null;
  isResult: boolean;
  previewLoading: boolean;
  errorMessage: string | null;
}) {
  const { t } = useTranslation();
  if (summary === null) {
    if (previewLoading || errorMessage !== null) return null;
    return (
      <p className="mt-3 text-sm text-muted-foreground">
        {t("runbooks.runbookImportDialog.selectAnArtifactToPreview")}
      </p>
    );
  }

  return (
    <>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        {(["imported", "skipped", "failed"] as const).map((key) => {
          const meta = SUMMARY_STATUS_META[key];
          return (
            <div key={key} className="rounded-lg border border-border bg-muted/20 px-3 py-3">
              <p className="text-xs uppercase tracking-wide text-muted-foreground">
                {t(isResult ? meta.finalKey : meta.previewKey)}
              </p>
              <p className="mt-1 text-2xl font-semibold">{summary[key]}</p>
            </div>
          );
        })}
      </div>
      <div className="mt-4 grid gap-2">
        {summary.results.map((result) => {
          const meta = SUMMARY_STATUS_META[result.status];
          const details = [
            ...(result.reason !== undefined && result.reason.length > 0 ? [result.reason] : []),
            ...(Array.isArray(result.warnings) ? result.warnings.filter((warning) => warning.trim().length > 0) : []),
          ];
          return (
            <div
              key={result.runbookId ?? result.title}
              className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border px-3 py-3"
            >
              <div>
                <p className="text-sm font-medium">{result.title}</p>
                {details.map((line) => (
                  <p key={line} className="mt-1 text-xs text-muted-foreground">
                    {line}
                  </p>
                ))}
              </div>
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs font-medium",
                  meta.cls,
                )}
              >
                {result.status === "imported" && <CheckCircle size={12} />}
                {result.status === "failed" && <AlertCircle size={12} />}
                {t(isResult ? meta.finalKey : meta.previewKey)}
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function RunbookImportDialog({
  open,
  artifact,
  conflictPolicy,
  includeGlobals,
  previewSummary,
  resultSummary,
  previewLoading,
  importLoading,
  errorMessage,
  onConflictPolicyChange,
  onIncludeGlobalsChange,
  onImport,
  onClose,
}: RunbookImportDialogProps) {
  const { t } = useTranslation();
  const summary = resultSummary ?? previewSummary;
  const isResult = resultSummary !== null;
  const product = artifact?.exportedBy?.product;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !importLoading) onClose(); }}>
      <DialogContent
        className="max-h-[88vh] overflow-hidden p-0 sm:max-w-4xl"
        onInteractOutside={(event) => { if (importLoading) event.preventDefault(); }}
        onEscapeKeyDown={(event) => { if (importLoading) event.preventDefault(); }}
      >
        <DialogHeader className="border-b border-border px-6 py-5">
          <DialogTitle>
            {t(
              isResult ? "runbooks.runbookImportDialog.importSummary" : "runbooks.runbookImportDialog.importRunbooks",
            )}
          </DialogTitle>
          <DialogDescription>
            {t(
              isResult ? "runbooks.runbookImportDialog.reviewTheImportedRunbooksAnd" : "runbooks.runbookImportDialog.previewTheArtifactChooseHow",
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="grid max-h-[calc(88vh-14rem)] gap-4 overflow-y-auto px-6 py-5">
          <div className="grid gap-3 rounded-lg border border-border bg-muted/20 p-4 sm:grid-cols-3">
            <div>
              <p className="text-xs uppercase tracking-wide text-muted-foreground">
                {t("runbooks.runbookImportDialog.exportedFrom")}
              </p>
              <p className="mt-1 text-sm font-medium">
                {(product === undefined ? undefined : PRODUCT_LABELS.get(product)) ??
                  t("runbooks.runbookImportDialog.unknown")}
              </p>
            </div>
            <div>
              <p className="text-xs uppercase tracking-wide text-muted-foreground">
                {t("runbooks.runbookImportDialog.exportedAt")}
              </p>
              <p className="mt-1 text-sm font-medium">{formatExportedAt(artifact?.exportedAt, t)}</p>
            </div>
            <div>
              <p className="text-xs uppercase tracking-wide text-muted-foreground">
                {t("runbooks.runbookImportDialog.runbooks")}
              </p>
              <p className="mt-1 text-sm font-medium">{artifact?.runbooks.length ?? 0}</p>
            </div>
          </div>

          {!isResult && (
            <ImportConflictPolicySection
              artifact={artifact}
              conflictPolicy={conflictPolicy}
              includeGlobals={includeGlobals}
              importLoading={importLoading}
              onConflictPolicyChange={onConflictPolicyChange}
              onIncludeGlobalsChange={onIncludeGlobalsChange}
            />
          )}

          <div className="rounded-lg border border-border p-4">
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs uppercase tracking-wide text-muted-foreground">
                {t(isResult ? "runbooks.runbookImportDialog.importResult" : "runbooks.runbookImportDialog.preview")}
              </p>
              {previewLoading && (
                <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 size={14} className="animate-spin" />
                  {t("runbooks.runbookImportDialog.preparingPreview")}
                </span>
              )}
            </div>
            {errorMessage !== null && errorMessage.length > 0 && (
              <div className="mt-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-3 text-sm text-destructive">
                <div className="flex items-start gap-2">
                  <AlertCircle size={16} className="mt-0.5 shrink-0" />
                  <span>{errorMessage}</span>
                </div>
              </div>
            )}
            <ImportSummarySection
              summary={summary}
              isResult={isResult}
              previewLoading={previewLoading}
              errorMessage={errorMessage}
            />
          </div>
        </div>

        <DialogFooter className="border-t border-border px-6 py-4">
          <Button variant="outline" onClick={onClose} disabled={importLoading}>
            {t(isResult ? "runbooks.runbookImportDialog.close" : "runbooks.runbookImportDialog.cancel")}
          </Button>
          {!isResult && (
            <Button onClick={onImport} disabled={importLoading || previewLoading || errorMessage !== null}>
              {t(importLoading ? "runbooks.runbookImportDialog.importing" : "runbooks.runbookImportDialog.importRunbooks")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
