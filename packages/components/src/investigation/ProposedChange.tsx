import { isJsonInputObject, type JsonInputObject } from "@bitsentry-ce/core/shared/json";
import { useTranslation } from "@bitsentry-ce/i18n";

import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { splitChangedLines } from "../lib/split-changed-lines";
import { readableKey } from "../runbook/recordTable";
import { parseJsonContainer } from "../runbook/runOutputFormat";
import { StructuredValue } from "../runbook/StructuredValue";

interface FieldChange {
  path: string;
  before: unknown;
  after: unknown;
}

const BOOKKEEPING_FIELDS = new Set(["id", "createdAt", "updatedAt", "revisionNumber"]);

const SIDE_LABEL_CLASS = "text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground";
const PANEL_CLASS = "space-y-3 rounded-lg border border-border bg-muted/30 px-3 py-2";

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function omitFields(value: JsonInputObject, omitted: ReadonlySet<string>): JsonInputObject {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !omitted.has(key)));
}

function splitSteps(value: JsonInputObject) {
  if (!Array.isArray(value.actions)) return { fields: value, steps: [] };
  return { fields: omitFields(value, new Set(["actions"])), steps: value.actions };
}

/** The steps by id, or null when an id is missing or repeated, so that they cannot be matched safely. */
function stepsById(steps: unknown[]): Map<string, JsonInputObject> | null {
  const byId = new Map<string, JsonInputObject>();
  for (const step of steps) {
    if (!isJsonInputObject(step) || typeof step.id !== "string" || byId.has(step.id)) return null;
    byId.set(step.id, step);
  }
  return byId;
}

function changesByKey(before: Iterable<[string, unknown]>, after: Iterable<[string, unknown]>, path: string): FieldChange[] {
  const old = new Map(before);
  const current = new Map(after);
  return [...new Set([...old.keys(), ...current.keys()])].flatMap((key) =>
    findChanges(old.get(key), current.get(key), path === "" ? key : `${path}.${key}`));
}

const numberedEntries = (items: unknown[]) => items.map((item, index): [string, unknown] => [String(index + 1), item]);

/** The differences inside two texts that both hold JSON, such as a plugin input; empty when they hold the same data. */
function findJsonTextChanges(before: unknown, after: unknown, path: string): FieldChange[] {
  if (typeof before !== "string" || typeof after !== "string") return [];
  const oldData = parseJsonContainer(before);
  const newData = parseJsonContainer(after);
  return oldData === null || newData === null ? [] : findChanges(oldData, newData, path);
}

/** Every value that differs, at the deepest field that holds it. Compares stored text, before hidden characters are marked. */
function findChanges(before: unknown, after: unknown, path = ""): FieldChange[] {
  if (before === after) return [];
  if (isJsonInputObject(before) && isJsonInputObject(after)) return changesByKey(Object.entries(before), Object.entries(after), path);
  if (Array.isArray(before) && Array.isArray(after)) {
    if ([...before, ...after].every(isJsonInputObject)) return changesByKey(numberedEntries(before), numberedEntries(after), path);
    if (JSON.stringify(before) === JSON.stringify(after)) return [];
  }
  const dataChanges = findJsonTextChanges(before, after, path);
  return dataChanges.length > 0 ? dataChanges : [{ path, before, after }];
}

const findReviewChanges = (before: JsonInputObject, after: JsonInputObject) =>
  findChanges(omitFields(before, BOOKKEEPING_FIELDS), omitFields(after, BOOKKEEPING_FIELDS));

function stepHeading(step: unknown, number?: number): string {
  const title = isJsonInputObject(step) && typeof step.title === "string" ? markHiddenCharacters(step.title) : "";
  return [number, title].filter((part) => part !== undefined && part !== "").join(" · ");
}

function StepDetails({ step, number, omitted }: { step: unknown; number?: number; omitted: ReadonlySet<string> }) {
  const heading = stepHeading(step, number);
  let details = step;
  if (isJsonInputObject(step)) details = omitFields(step, typeof step.title === "string" ? new Set([...omitted, "title"]) : omitted);
  return (
    <div className="min-w-0 space-y-1.5">
      {heading !== "" && <p className="text-[13px] font-medium leading-5 [overflow-wrap:anywhere]">{heading}</p>}
      {hasValue(details) && <StructuredValue value={details} complete />}
    </div>
  );
}

function ChangeSide({ label, value, number, keepBookkeeping = false }: {
  label: string;
  value: unknown;
  number?: number;
  keepBookkeeping?: boolean;
}) {
  const omitted = keepBookkeeping ? new Set<string>() : BOOKKEEPING_FIELDS;
  const isRunbook = isJsonInputObject(value) && Array.isArray(value.actions);
  const { fields, steps } = isRunbook ? splitSteps(value) : { fields: {}, steps: [value] };
  const runbookFields = omitFields(fields, omitted);
  return (
    <div className="min-w-0 space-y-1">
      <p className={SIDE_LABEL_CLASS}>{label}</p>
      <div className={`max-h-80 overflow-y-auto ${PANEL_CLASS}`}>
        {hasValue(runbookFields) && <StructuredValue value={runbookFields} complete />}
        {steps.map((step, index) => (
          <StepDetails key={index} step={step} number={isRunbook ? index + 1 : number} omitted={omitted} />
        ))}
      </div>
    </div>
  );
}

function ChangeRow({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="m-0 max-h-80 min-w-0 overflow-y-auto"><StructuredValue value={value} complete /></dd>
    </div>
  );
}

function SharedLines({ text }: { text: string }) {
  if (text === "") return null;
  return <p className="whitespace-pre-line text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">{markHiddenCharacters(text)}</p>;
}

function ChangedFields({ changes }: { changes: FieldChange[] }) {
  const { t } = useTranslation();
  return changes.map(({ path, before, after }) => {
    const split = typeof before === "string" && typeof after === "string" ? splitChangedLines(before, after) : null;
    const lines = split !== null && (split.head !== "" || split.tail !== "") ? split : { head: "", before, after, tail: "" };
    const shown = (side: unknown) => side !== undefined && !(lines === split && side === "");
    return (
      <div key={path} className="min-w-0 space-y-1">
        <p className="text-xs font-medium text-foreground/80 [overflow-wrap:anywhere]">{readableKey(markHiddenCharacters(path))}</p>
        <SharedLines text={lines.head} />
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px] leading-5">
          {shown(lines.before) && <ChangeRow label={t("common.structured.before")} value={lines.before} />}
          {shown(lines.after) && <ChangeRow label={t("common.structured.after")} value={lines.after} />}
        </dl>
        <SharedLines text={lines.tail} />
      </div>
    );
  });
}

function StepOrder({ label, steps }: { label: string; steps: JsonInputObject[] }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <ol className="list-decimal pl-5 text-[13px] leading-5">
        {steps.map((step, index) => <li key={index} className="[overflow-wrap:anywhere]">{stepHeading(step)}</li>)}
      </ol>
    </div>
  );
}

function ComparedStep({ before, after, number }: { before: JsonInputObject | undefined; after: JsonInputObject; number: number }) {
  const { t } = useTranslation();
  if (before === undefined) return <ChangeSide label={t("common.structured.after")} value={after} number={number} />;
  const changes = findReviewChanges(before, after);
  const heading = stepHeading(after, number);
  if (changes.length === 0) return <p className="px-3 text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">{heading}</p>;
  return (
    <div className={PANEL_CLASS}>
      <p className="text-[13px] font-medium leading-5 [overflow-wrap:anywhere]">{heading}</p>
      <ChangedFields changes={changes} />
    </div>
  );
}

function ComparedSides({ before, after }: { before: unknown; after: unknown }) {
  const { t } = useTranslation();
  const fullSides = (
    <>
      <ChangeSide label={t("common.structured.before")} value={before} keepBookkeeping />
      <ChangeSide label={t("common.structured.after")} value={after} keepBookkeeping />
    </>
  );
  if (!isJsonInputObject(before) || !isJsonInputObject(after)) return fullSides;
  const old = splitSteps(before);
  const current = splitSteps(after);
  const oldSteps = stepsById(old.steps);
  const currentSteps = stepsById(current.steps);
  if (oldSteps === null || currentSteps === null) return fullSides;

  const changes = findReviewChanges(old.fields, current.fields);
  const removed = [...oldSteps].flatMap(([id, step], index) => (currentSteps.has(id) ? [] : [{ id, step, number: index + 1 }]));
  const oldOrder = [...oldSteps.keys()].filter((id) => currentSteps.has(id));
  const currentOrder = [...currentSteps.keys()].filter((id) => oldSteps.has(id));
  const reordered = oldOrder.some((id, index) => id !== currentOrder[index]);
  return (
    <>
      {changes.length > 0 && <div className={PANEL_CLASS}><ChangedFields changes={changes} /></div>}
      {reordered && (
        <div className={PANEL_CLASS}>
          <p className="text-xs font-medium text-foreground/80">{t("common.incidentArtifactsRail.proposal.steps")}</p>
          <StepOrder label={t("common.structured.before")} steps={[...oldSteps.values()]} />
          <StepOrder label={t("common.structured.after")} steps={[...currentSteps.values()]} />
        </div>
      )}
      {[...currentSteps].map(([id, step], index) => (
        <ComparedStep key={id} before={oldSteps.get(id)} after={step} number={index + 1} />
      ))}
      {removed.map(({ id, step, number }) => (
        <ChangeSide key={id} label={t("common.structured.before")} value={step} number={number} />
      ))}
      <details className="min-w-0">
        <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
          {t("common.structured.showFullChange")}
        </summary>
        <div className="mt-2 space-y-3">{fullSides}</div>
      </details>
    </>
  );
}

/** What one proposed operation changes: only the differences when both sides exist, else the one side in full. */
export function ProposedChange({ before, after }: { before: unknown; after: unknown }) {
  const { t } = useTranslation();
  const hasBefore = hasValue(before);
  const hasAfter = hasValue(after);
  if (!hasBefore && !hasAfter) return null;
  return (
    <details open className="mt-2 min-w-0 pl-6">
      <summary className="cursor-pointer text-xs font-medium text-foreground/80 hover:text-foreground">
        {t("common.structured.showChange")}
      </summary>
      <div className="mt-2 space-y-3">
        {hasBefore && hasAfter && <ComparedSides before={before} after={after} />}
        {hasBefore && !hasAfter && <ChangeSide label={t("common.structured.before")} value={before} />}
        {!hasBefore && hasAfter && <ChangeSide label={t("common.structured.after")} value={after} />}
      </div>
    </details>
  );
}
