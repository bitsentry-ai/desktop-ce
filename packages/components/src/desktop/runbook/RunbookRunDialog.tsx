import { useId, useRef } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { isRuntimeParameterMissing } from "./editorStateHelpers";
import type { RuntimeParameterDefinition, TranslationFn } from "./types";

function runtimeParameterPlaceholder(
  parameter: RuntimeParameterDefinition,
  t: TranslationFn,
): string {
  if (parameter.secure) return t("runbooks.runbook.enterSecureValue");
  const value = parameter.defaultValue ?? "";
  if (value.length > 0) return t("runbooks.runbook.defaultParameterValue", { value });
  return t("runbooks.runbook.enterValue");
}

function RuntimeParameterField({
  parameter,
  value,
  visible,
  missing,
  onValueChange,
  onToggleVisibility,
  t,
}: {
  parameter: RuntimeParameterDefinition;
  value: string;
  visible: boolean;
  missing: boolean;
  onValueChange: (key: string, value: string) => void;
  onToggleVisibility: (key: string) => void;
  t: TranslationFn;
}) {
  const inputId = useId();
  const { secure } = parameter;
  const description = parameter.description ?? "";

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-xs font-medium">
          {parameter.label ?? parameter.key}
          {parameter.required && <span className="ml-1 text-destructive">*</span>}
        </label>
        {secure && (
          <span className="rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
            {t("runbooks.runbook.secure")}
          </span>
        )}
      </div>
      <div className="flex gap-2">
        <input
          id={inputId}
          type={secure && !visible ? "password" : "text"}
          value={value}
          onChange={(event) => {
            onValueChange(parameter.key, event.target.value);
          }}
          autoComplete={secure ? "new-password" : "off"}
          placeholder={runtimeParameterPlaceholder(parameter, t)}
          className={cn(
            "min-w-0 flex-1 rounded-md border bg-muted/30 px-3 py-2 text-xs outline-none transition-colors focus:border-primary/50",
            missing ? "border-destructive/50" : "border-border",
          )}
        />
        {secure && (
          <button
            type="button"
            onClick={() => {
              onToggleVisibility(parameter.key);
            }}
            className="rounded-md border border-border px-2 py-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t(visible ? "runbooks.runbook.hide" : "runbooks.runbook.show")}
          </button>
        )}
      </div>
      {description.length > 0 && <p className="text-xs text-muted-foreground/70">{description}</p>}
      <p className="text-xs text-muted-foreground/50">
        {t("runbooks.runbook.usedBy")} {[...new Set(parameter.actionTitles)].join(", ")}
      </p>
      {parameter.raw === true && (
        <p role="note" className="text-xs text-destructive">{t("runbooks.runbook.rawValuesCanRunAsCommands")}</p>
      )}
      {missing && (
        <p className="text-xs text-destructive">{t("runbooks.runbook.thisValueIsRequired")}</p>
      )}
      {secure && value.length > 0 && value.length < 4 && (
        <p className="text-xs font-medium text-foreground">
          {t("runbooks.runbook.shortSecureValuesCanRedact")}
        </p>
      )}
    </div>
  );
}

type RunbookRunDialogProps = {
  open: boolean;
  runtimeParameters: RuntimeParameterDefinition[];
  runtimeParameterValues: Record<string, string>;
  visibleSecureParameters: Set<string>;
  missingRuntimeRequiredParameterCount: number;
  onValueChange: (key: string, value: string) => void;
  onToggleVisibility: (key: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  t: TranslationFn;
};

export function RunbookRunDialog({
  open,
  runtimeParameters,
  runtimeParameterValues,
  visibleSecureParameters,
  missingRuntimeRequiredParameterCount,
  onValueChange,
  onToggleVisibility,
  onCancel,
  onSubmit,
  t,
}: RunbookRunDialogProps) {
  const openerRef = useRef<HTMLElement | null>(null);
  return (
    <Dialog open={open} onOpenChange={onCancel}>
      {/* A click next to the dialog does not throw the typed values away. */}
      <DialogContent
        onInteractOutside={(event) => { event.preventDefault(); }}
        onOpenAutoFocus={() => {
          if (document.activeElement instanceof HTMLElement) openerRef.current = document.activeElement;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          openerRef.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("runbooks.runbook.runParameters")}</DialogTitle>
          <DialogDescription>{t("runbooks.runbook.valuesAreUsedForThis")}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
          className="space-y-4"
        >
          <div className="max-h-[60vh] space-y-3 overflow-y-auto">
            {runtimeParameters.map((parameter) => (
              <RuntimeParameterField
                key={parameter.key}
                parameter={parameter}
                value={runtimeParameterValues[parameter.key] ?? ""}
                visible={visibleSecureParameters.has(parameter.key)}
                missing={open && isRuntimeParameterMissing(parameter, runtimeParameterValues)}
                onValueChange={onValueChange}
                onToggleVisibility={onToggleVisibility}
                t={t}
              />
            ))}
          </div>
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground/60">
              {t("runbooks.runbook.secureValuesAreHiddenFrom")}
            </p>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={onCancel}>
                {t("common.actions.cancel")}
              </Button>
              <Button type="submit" size="sm" disabled={missingRuntimeRequiredParameterCount > 0}>
                {t("runbooks.runbook.run")}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
