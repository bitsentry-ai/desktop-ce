import { useCallback, useContext, useState } from "react";
import { useTranslation } from "@bitsentry-ce/i18n";

import { createNameMarker, markHiddenCharacters, NameMarkerContext } from "../lib/mark-hidden-characters";
import { cn } from "../lib/utils";
import { SHOW_FOLDED_ROWS_EVENT } from "../chat/citationDom";
import {
  isIdentifierColumn,
  readableKey,
  recordColumnLabel,
  severityTone,
  type RecordTable,
} from "./recordTable";

/** A lower-case snake_case token such as `vendor_fix_available`: a state name, which reads better as words. */
const ENUM_VALUE = /^[a-z]+(?:_[a-z]+)+$/;

function formatCell(stored: unknown): string {
  const cell = markHiddenCharacters(stored);
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "string") return ENUM_VALUE.test(cell) ? readableKey(cell) : cell;
  if (typeof cell === "number" || typeof cell === "boolean") return String(cell);
  return JSON.stringify(cell);
}

const SEVERITY_DOT_CLASS = {
  critical: "bg-foreground",
  warning: "bg-muted-foreground/60",
} as const;

/** A preview only hides rows when it saves at least this many. */
const MIN_HIDDEN_ROWS = 3;

/**
 * A record list as a table: one row per record, the columns that tell records apart. With `previewRows`, a long table
 * shows that many rows first and the rest one click away.
 */
export function RecordTableView({ table, previewRows }: { table: RecordTable; previewRows?: number }) {
  const { t } = useTranslation();
  const [showAllRows, setShowAllRows] = useState(false);

  // Going to a quote in a row the preview leaves out shows all rows.
  const rootRef = useCallback((root: HTMLDivElement) => {
    const showAll = () => { setShowAllRows(true); };
    root.addEventListener(SHOW_FOLDED_ROWS_EVENT, showAll);
    return () => { root.removeEventListener(SHOW_FOLDED_ROWS_EVENT, showAll); };
  }, []);
  const previewable = previewRows !== undefined && table.rows.length >= previewRows + MIN_HIDDEN_ROWS;
  const rows = previewable && !showAllRows ? table.rows.slice(0, previewRows) : table.rows;
  // Number columns are short; they take a narrow right-aligned track so the
  // text columns share the rest of the pane instead of scrolling sideways.
  const numeric = new Set(
    table.columns.filter((column) =>
      table.rows.every(
        (row) => row[column] === undefined || typeof row[column] === "number",
      ),
    ),
  );
  const names = table.columns.map(useContext(NameMarkerContext) ?? createNameMarker());
  return (
    <div ref={rootRef} className="border-t border-border" data-collapsed={previewable && !showAllRows ? "true" : undefined}>
      <p className="px-3 py-2 text-xs text-muted-foreground" data-citation-skip="">
        {t("common.results.recordCount", { count: table.total })}
        {table.name !== null && (
          <>
            {" · "}
            <span className="font-mono text-foreground/80">{markHiddenCharacters(table.name)}</span>
          </>
        )}
      </p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[28rem] table-fixed border-collapse text-left text-[13px] leading-5">
          <thead>
            <tr className="border-y border-border bg-muted/40">
              {table.columns.map((column, index) => (
                <th
                  key={column}
                  scope="col"
                  title={names[index]}
                  className={cn(
                    "h-8 truncate px-3 text-xs font-medium text-muted-foreground",
                    numeric.has(column) && "w-24 text-right",
                    isIdentifierColumn(column) && "w-40",
                  )}
                >
                  {recordColumnLabel(names[index] ?? column, names)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr
                // Records have no stable id of their own; their order is fixed by the payload.
                key={index}
                className="border-b border-border/60 last:border-b-0 hover:bg-muted/40"
              >
                {table.columns.map((column) => {
                  const text = formatCell(row[column]);
                  const tone = severityTone(column, row[column]);
                  // Identifiers and numbers stay on one line; other text wraps to two, so names that differ only near
                  // the end (package versions, hostnames) stay readable.
                  const singleLine = numeric.has(column) || isIdentifierColumn(column);
                  const plain = singleLine ? text : <span className="line-clamp-2 [overflow-wrap:anywhere]">{text}</span>;
                  return (
                    <td
                      key={column}
                      title={text}
                      className={cn(
                        "h-9 px-3 text-foreground",
                        singleLine ? "truncate" : "py-1.5",
                        numeric.has(column) && "text-right tabular-nums",
                        isIdentifierColumn(column) && "font-mono text-xs",
                      )}
                    >
                      {tone === null && plain}
                      {tone !== null && (
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <span
                            aria-hidden="true"
                            className={cn("size-1.5 shrink-0 rounded-full", SEVERITY_DOT_CLASS[tone])}
                          />
                          {text}
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(previewable || table.total > table.rows.length) && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border px-3 py-2 text-xs text-muted-foreground" data-citation-skip="">
          <span>
            {t("common.results.recordsShown", {
              shown: rows.length,
              count: table.total,
            })}
          </span>
          {previewable && (
            <button
              type="button"
              aria-expanded={showAllRows}
              onClick={() => {
                setShowAllRows((current) => !current);
              }}
              className="rounded-sm font-medium text-foreground/80 underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {!showAllRows && t("common.markdown.showAllRows", { count: table.rows.length })}
              {showAllRows && t("common.structured.showFewer")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
