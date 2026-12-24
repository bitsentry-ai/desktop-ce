import type { JsonObject } from '../json.types'
import { useTranslation } from "@bitsentry-ce/i18n";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { formatStructuredValue } from "../lib/jsonDisplay";
import { createNameMarker, markHiddenCharacters } from "../lib/mark-hidden-characters";
import { StructuredValue } from "./StructuredValue";

// Past this many lines a value stops being a glanceable cell and starts pushing
// the rest of the table off screen, so it scrolls within a fixed height instead.
const SCROLLABLE_VALUE_LINE_THRESHOLD = 12;

function parsedObject(value: unknown): object | null {
  if (value !== null && typeof value === "object") return value;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function StructuredValueCell({ value }: { value: unknown }) {
  const formatted = formatStructuredValue(markHiddenCharacters(value));
  const nested = parsedObject(value);
  if (nested !== null) {
    const long = formatted.split("\n").length > SCROLLABLE_VALUE_LINE_THRESHOLD;
    return (
      <div className={long ? "max-h-64 overflow-y-auto" : undefined}>
        <StructuredValue value={nested} />
      </div>
    );
  }

  if (formatted.split("\n").length <= SCROLLABLE_VALUE_LINE_THRESHOLD) {
    return <span className="whitespace-pre-wrap">{formatted}</span>;
  }

  return (
    <div className="max-h-64 overflow-y-auto whitespace-pre-wrap">
      {formatted}
    </div>
  );
}

type LogFilterMetadata = {
  matchCount: number;
  groupNames: string[];
  error?: string;
};

function getLogFilterMetadata(metadata: JsonObject | undefined): LogFilterMetadata | null {
  const raw = metadata?.logFilter;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  let matchCount: number | undefined;
  if ("matchCount" in raw && typeof raw.matchCount === "number") {
    matchCount = raw.matchCount;
  }

  let groupNames: string[] = [];
  if ("groupNames" in raw && Array.isArray(raw.groupNames)) {
    groupNames = raw.groupNames.filter(
      (item): item is string => typeof item === "string",
    );
  }

  let error: string | undefined;
  if ("error" in raw && typeof raw.error === "string") {
    error = raw.error;
  }

  if (matchCount === undefined && groupNames.length === 0 && error === undefined) {
    return null;
  }

  const parsedMetadata: LogFilterMetadata = {
    matchCount: matchCount ?? 0,
    groupNames,
  };
  if (error !== undefined) {
    parsedMetadata.error = error;
  }

  return parsedMetadata;
}

export function StructuredOutputDisplay({
  metadata,
  structuredOutput,
  collapsed = false,
}: {
  metadata?: JsonObject;
  structuredOutput?: JsonObject;
  /**
   * Starts the extracted fields folded under their heading. Results pages pass
   * it because the step's output block above already shows the same values.
   */
  collapsed?: boolean;
}) {
  const { t } = useTranslation();
  const structuredEntries = Object.entries(structuredOutput ?? {});
  const markName = createNameMarker();
  const logFilterMetadata = markHiddenCharacters(getLogFilterMetadata(metadata));
  const showStructuredOutput =
    structuredEntries.length > 0 || logFilterMetadata !== null;

  if (!showStructuredOutput) {
    return null;
  }

  let logFilterContent: ReactNode = null;
  if (logFilterMetadata !== null) {
    let matchUnit = "matches";
    if (logFilterMetadata.matchCount === 1) {
      matchUnit = "match";
    }

    let groupsContent: ReactNode = null;
    if (logFilterMetadata.groupNames.length > 0) {
      groupsContent = (
        <>
          <span aria-hidden="true">•</span>
          <span>{logFilterMetadata.groupNames.join(", ")}</span>
        </>
      );
    }

    logFilterContent = (
      <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span>
          {logFilterMetadata.matchCount} {matchUnit}
        </span>
        {groupsContent}
      </div>
    );
  }

  let valuesContent: ReactNode;
  if (logFilterMetadata?.error !== undefined) {
    valuesContent = (
      <div className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-xs text-destructive">
        {logFilterMetadata.error}
      </div>
    );
  } else if (structuredEntries.length === 0) {
    valuesContent = (
      <p className="text-xs italic text-muted-foreground">
        {t("common.structuredOutputDisplay.noValuesExtracted")}
      </p>
    );
  } else {
    valuesContent = (
      <div className="overflow-hidden rounded-lg border border-border">
        <table className="w-full table-fixed divide-y divide-border text-xs">
          <tbody className="divide-y divide-border">
            {structuredEntries.map(([key, value]) => (
              <tr key={key}>
                <td className="w-40 break-words bg-muted/20 px-3 py-2 align-top font-mono text-xs text-muted-foreground">
                  {markName(key)}
                </td>
                <td className="px-3 py-2 align-top font-mono text-xs text-foreground [overflow-wrap:anywhere]">
                  <StructuredValueCell value={value} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  const heading = t("common.structuredOutputDisplay.structuredOutput");
  const collapsible =
    collapsed &&
    structuredEntries.length > 0 &&
    logFilterMetadata?.error === undefined;

  if (collapsible) {
    return (
      <details className="group">
        <summary className="mb-2 flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden="true"
            className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
          />
          {heading}
          <span className="font-normal normal-case tracking-normal">
            {t("common.structuredOutputDisplay.fieldCount", {
              count: structuredEntries.length,
            })}
          </span>
        </summary>
        {logFilterContent}
        {valuesContent}
      </details>
    );
  }

  return (
    <div>
      <div className="mb-2 text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">
        {heading}
      </div>
      {logFilterContent}
      {valuesContent}
    </div>
  );
}
