import type { ReactNode } from "react";
import type { JsonInputObject } from "@bitsentry-ce/core/shared/json";
import { useTranslation } from "@bitsentry-ce/i18n";

import { diffLines, type LineRun } from "../lib/diff-lines";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { cn } from "../lib/utils";
import { ExactText, isCodeText } from "./ExactText";
import { findChanges, omitFields, pairLines, type FieldChange } from "./field-changes";
import { readableKey } from "./recordTable";
import { StructuredValue, type FieldLabel } from "./StructuredValue";

const DELETED_CLASS = "-mx-1 block rounded-sm bg-muted px-1 text-muted-foreground line-through";
const INSERTED_CLASS = "-mx-1 block rounded-sm bg-primary/10 px-1 text-foreground no-underline";
const CONTEXT_LINES = 2;

/** The part of a step that says what it runs, and the fields it leaves for the rows below. */
function splitSummary(step: JsonInputObject) {
  const names = new Map([["http", ["method", "url"]], ["shell", ["command"]]]).get(String(step.type)) ?? [];
  const shown = names.filter((name) => typeof step[name] === "string" && step[name] !== "");
  const inHeading = ["title", "type"].filter((name) => typeof step[name] === "string");
  return {
    shown,
    summary: shown.map((name) => step[name]).join(" "),
    rows: omitFields(step, new Set([...shown, ...inHeading])),
    settings: omitFields(step, new Set(inHeading)),
  };
}

/** The translated name of a step type. */
export function useStepTypeLabel() {
  const { t } = useTranslation();
  return (type: string) => t(`runbooks.runbooks.actionType.${type}`, { defaultValue: readableKey(markHiddenCharacters(type)) });
}

function TextLines({ lines }: { lines: string[] }) {
  return lines.map((line, index) => <span key={index} className="block min-h-5">{markHiddenCharacters(line)}</span>);
}

function SharedLines({ lines, isFirst, isLast }: { lines: string[]; isFirst: boolean; isLast: boolean }) {
  const { t } = useTranslation();
  const start = isFirst ? 0 : Math.min(CONTEXT_LINES, lines.length);
  const end = isLast ? lines.length : Math.max(start, lines.length - CONTEXT_LINES);
  if (end - start < 2) return <div className="text-muted-foreground"><TextLines lines={lines} /></div>;
  return (
    <div className="text-muted-foreground">
      <TextLines lines={lines.slice(0, start)} />
      <span className="block font-sans text-xs leading-5">{t("common.structured.unchangedLines", { count: end - start })}</span>
      <TextLines lines={lines.slice(end)} />
    </div>
  );
}

function ChangedLines({ before, after, name }: { before: string[]; after: string[]; name: string }) {
  const { t } = useTranslation();
  const runs = diffLines(before, after);
  const renderRun = ({ kind, lines }: LineRun, index: number) => {
    if (kind === "same") return <SharedLines key={index} lines={lines} isFirst={index === 0} isLast={index === runs.length - 1} />;
    if (kind === "removed") {
      return <del key={index} className={DELETED_CLASS}><span className="sr-only">{t("common.structured.before")}</span><TextLines lines={lines} /></del>;
    }
    return <ins key={index} className={INSERTED_CLASS}><span className="sr-only">{t("common.structured.after")}</span><TextLines lines={lines} /></ins>;
  };
  return (
    <div className={cn("whitespace-pre-wrap [overflow-wrap:anywhere]", isCodeText(after.join("\n"), name) && "font-mono text-[12px]")}>
      {runs.map(renderRun)}
    </div>
  );
}

/** The lines to compare one by one; null for a value that shows whole. */
function linesOf(value: unknown): string[] | null {
  if (typeof value === "string" && value !== "") return value.split("\n");
  return pairLines(value);
}

function ChangedValue({ path, before, after }: FieldChange) {
  const { t } = useTranslation();
  const [name] = path;
  const oldLines = linesOf(before);
  const newLines = linesOf(after);
  if (oldLines !== null && newLines !== null && typeof before === typeof after) return <ChangedLines before={oldLines} after={newLines} name={name} />;
  return (
    <>
      {before !== undefined && (
        <del className={DELETED_CLASS}>
          <span className="sr-only">{t("common.structured.before")}</span>
          <StructuredValue value={before} complete name={name} />
        </del>
      )}
      {after !== undefined && (
        <ins className={INSERTED_CLASS}>
          <span className="sr-only">{t("common.structured.after")}</span>
          <StructuredValue value={after} complete name={name} />
        </ins>
      )}
    </>
  );
}

/** What differs between two versions of a record: each changed field with its old value, then its new one. */
export function ChangedFields({ before, after, fieldLabel }: { before: JsonInputObject; after: JsonInputObject; fieldLabel?: FieldLabel }) {
  const typeLabel = useStepTypeLabel();
  const changes = findChanges(before, after);
  if (changes.length === 0) return null;
  const shown = ({ path }: FieldChange, value: unknown) => (path.join() === "type" && typeof value === "string" ? typeLabel(value) : value);
  return (
    <dl className="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px] leading-5">
      {changes.map((change) => {
        const [field, ...inside] = change.path;
        return (
          <div key={JSON.stringify(change.path)} className="contents">
            <dt className="max-w-[11rem] text-muted-foreground [overflow-wrap:anywhere]">
              {fieldLabel?.(field) ?? readableKey(markHiddenCharacters(field))}
              {inside.length > 0 && <span className="font-mono text-[12px]">{` ${markHiddenCharacters(inside.join("."))}`}</span>}
            </dt>
            <dd className="m-0 min-w-0">
              <ChangedValue path={change.path} before={shown(change, change.before)} after={shown(change, change.after)} />
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/**
 * What a step runs on one line, then its other fields as rows, all as stored; the title and type belong in the heading.
 * With `before`, the rows show only what differs from that version of the step, and the line shows unless all of it
 * differs. `foldRows` wraps the full rows, which then also show under the changes, with the line's own fields when the
 * line is hidden.
 */
export function StepFields({ step, before, fieldLabel, mutedSummary, foldRows }: {
  step: JsonInputObject;
  before?: JsonInputObject;
  fieldLabel?: FieldLabel;
  mutedSummary?: boolean;
  foldRows?: (rows: ReactNode) => ReactNode;
}) {
  const { shown, summary, rows, settings } = splitSummary(step);
  const isInChanges = before !== undefined && shown.every((name) => before[name] !== step[name]);
  const folded = isInChanges ? settings : rows;
  const allRows = Object.keys(folded).length > 0 && <StructuredValue value={folded} fieldLabel={fieldLabel} complete />;
  return (
    <>
      {summary !== "" && !isInChanges && (
        <div className={cn("text-[13px] leading-5", (mutedSummary === true || before !== undefined) && "text-muted-foreground")}>
          <ExactText text={summary} name={step.type === "shell" ? "command" : "url"} />
        </div>
      )}
      {before !== undefined && <ChangedFields before={before} after={step} fieldLabel={fieldLabel} />}
      {foldRows === undefined && before === undefined && allRows}
      {foldRows !== undefined && allRows !== false && foldRows(allRows)}
    </>
  );
}
