import type {
  RunbookHttpHeader,
  RunbookHttpMethod,
} from "../../services";
import { hasRepeatedHeader } from "./actionHelpers";
import {
  createEmptyHttpHeader,
  type RunbookActionTypeFieldsProps,
} from "./RunbookActionFieldShared";

type RunbookHttpActionFieldsProps = Pick<
  RunbookActionTypeFieldsProps,
  | "action"
  | "actionMeta"
  | "headers"
  | "httpMethods"
  | "httpBodyPlaceholder"
  | "httpBodyValue"
  | "isGetHttpMethod"
  | "onActionChange"
  | "t"
>;

export function RunbookHttpActionFields({
  action,
  actionMeta,
  headers,
  httpMethods,
  httpBodyPlaceholder,
  httpBodyValue,
  isGetHttpMethod,
  onActionChange,
  t,
}: RunbookHttpActionFieldsProps) {
  const changeHeader = (index: number, header: RunbookHttpHeader) => {
    onActionChange({ ...action, headers: headers.map((item, itemIndex) => (itemIndex === index ? header : item)) });
  };
  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <select
          value={action.method ?? "GET"}
          onChange={(event) => {
            const method = event.target.value as RunbookHttpMethod;
            let body = action.body;
            if (method === "GET") {
              body = undefined;
            }

            onActionChange({
              ...action,
              method,
              body,
            });
          }}
          className="rounded-lg border border-border bg-background px-2 py-2 text-xs outline-none"
        >
          {httpMethods.map((method) => (
            <option key={method} value={method}>
              {method}
            </option>
          ))}
        </select>
        <input
          value={action.url ?? ""}
          onChange={(event) => {
            onActionChange({
              ...action,
              url: event.target.value,
            });
          }}
          placeholder={t(actionMeta.http.fieldPlaceholderKey)}
          className="min-w-0 flex-1 rounded-lg border border-border bg-muted/30 px-3 py-2 font-mono text-xs outline-none transition-colors focus:border-primary/50"
        />
      </div>
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground/60">
            {t("runbooks.runbook.headers")}
          </label>
          <button
            type="button"
            onClick={() => {
              onActionChange({
                ...action,
                headers: [...(action.headers ?? []), createEmptyHttpHeader()],
              });
            }}
            className="text-xs uppercase tracking-wide text-muted-foreground transition-colors hover:text-foreground"
          >
            {t("runbooks.runbook.addHeader")}
          </button>
        </div>
        <div className="space-y-2">
          {headers.length === 0 && (
            <p className="rounded-lg border border-dashed border-border bg-muted/10 px-3 py-2 text-xs text-muted-foreground/60">
              {t("runbooks.runbook.noHeadersConfigured")}
            </p>
          )}
          {headers.map((header, headerIndex) => (
            <div key={`${action.id}:header:${String(headerIndex)}`} className="flex gap-2">
              <input
                value={header.key}
                onChange={(event) => { changeHeader(headerIndex, { ...header, key: event.target.value }); }}
                placeholder={t("runbooks.runbook.headerName")}
                className="w-1/3 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs outline-none transition-colors focus:border-primary/50"
              />
              <input
                value={header.value}
                onChange={(event) => { changeHeader(headerIndex, { ...header, value: event.target.value }); }}
                placeholder={t("runbooks.runbook.headerValue")}
                className="min-w-0 flex-1 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs outline-none transition-colors focus:border-primary/50"
              />
              <button
                type="button"
                onClick={() => {
                  const nextHeaders = headers.filter((_item, index) => index !== headerIndex);
                  onActionChange({
                    ...action,
                    headers: nextHeaders.length > 0 ? nextHeaders : undefined,
                  });
                }}
                className="rounded-lg border border-border px-2 py-2 text-xs text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
              >
                {t("common.actions.remove")}
              </button>
            </div>
          ))}
          {hasRepeatedHeader(headers) && (
            <p role="alert" className="text-xs text-destructive">
              {t("runbooks.runbook.headerRepeated")}
            </p>
          )}
        </div>
      </div>
      <div>
        <label className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-muted-foreground/60">
          {t("runbooks.runbook.body")}
        </label>
        <textarea
          value={httpBodyValue}
          onChange={(event) => {
            onActionChange({
              ...action,
              body: event.target.value,
            });
          }}
          rows={4}
          disabled={isGetHttpMethod}
          placeholder={httpBodyPlaceholder}
          className="w-full resize-none rounded-lg border border-border bg-muted/30 px-3 py-2 font-mono text-xs outline-none transition-colors focus:border-primary/50 disabled:cursor-not-allowed disabled:opacity-60"
        />
      </div>
    </div>
  );
}
