import { isJsonInputObject, type JsonInputObject } from "@bitsentry-ce/core/shared/json";
import { useTranslation } from "@bitsentry-ce/i18n";

import type { RunbookAuthoringProposalReview } from "../services/contracts";
import { diffLines, type LineRun } from "../lib/diff-lines";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { cn } from "../lib/utils";
import { ExactText, isCodeText } from "../runbook/ExactText";
import { readableKey } from "../runbook/recordTable";
import { parseJsonContainer } from "../runbook/runOutputFormat";
import { StructuredValue } from "../runbook/StructuredValue";
import { Badge } from "../ui/badge";

interface FieldChange {
  path: string;
  before: unknown;
  after: unknown;
}

const BOOKKEEPING_FIELDS = new Set(["id", "createdAt", "updatedAt", "revisionNumber"]);

const STEP_STATE_KEYS = {
  added: "common.incidentArtifactsRail.proposal.stepAdded",
  changed: "common.incidentArtifactsRail.proposal.stepChanged",
  removed: "common.incidentArtifactsRail.proposal.stepRemoved",
};

interface StepChange {
  state?: keyof typeof STEP_STATE_KEYS;
  step: unknown;
  number?: number;
  /** What differs from the old step; missing when the whole step is shown. */
  changes?: FieldChange[];
}

interface Comparison {
  /** Runbook fields to show whole, for a runbook that has no old side. */
  fields: JsonInputObject;
  changes: FieldChange[];
  order?: { before: JsonInputObject[]; after: JsonInputObject[] };
  steps: StepChange[];
}

const DELETED_CLASS = "block text-muted-foreground line-through";
const INSERTED_CLASS = "-mx-1 block rounded-sm bg-primary/5 px-1 text-foreground no-underline";
const CONTEXT_LINES = 2;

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

const hasTitle = (step: JsonInputObject) => typeof step.title === "string" && step.title !== "";

function stepHeading(step: unknown, number?: number): string {
  const title = isJsonInputObject(step) && typeof step.title === "string" ? markHiddenCharacters(step.title) : "";
  return [number, title].filter((part) => part !== undefined && part !== "").join(" · ");
}

const isRunbook = (value: unknown): value is JsonInputObject & { actions: unknown[] } =>
  isJsonInputObject(value) && Array.isArray(value.actions);

function compareRunbooks(before: JsonInputObject, after: JsonInputObject): Comparison | null {
  const old = splitSteps(before);
  const current = splitSteps(after);
  const oldSteps = stepsById(old.steps);
  const currentSteps = stepsById(current.steps);
  if (oldSteps === null || currentSteps === null) return null;

  const oldOrder = [...oldSteps.keys()].filter((id) => currentSteps.has(id));
  const currentOrder = [...currentSteps.keys()].filter((id) => oldSteps.has(id));
  const reordered = oldOrder.some((id, index) => id !== currentOrder[index]);
  const steps = [...currentSteps].flatMap(([id, step], index): StepChange[] => {
    const oldStep = oldSteps.get(id);
    if (oldStep === undefined) return [{ state: "added", step, number: index + 1 }];
    const changes = findReviewChanges(oldStep, step);
    return changes.length === 0 ? [] : [{ state: "changed", step, number: index + 1, changes }];
  });
  const removed = [...oldSteps].flatMap(([id, step], index): StepChange[] =>
    (currentSteps.has(id) ? [] : [{ state: "removed", step, number: index + 1 }]));
  return {
    fields: {},
    changes: findReviewChanges(old.fields, current.fields),
    order: reordered ? { before: [...oldSteps.values()], after: [...currentSteps.values()] } : undefined,
    steps: [...steps, ...removed],
  };
}

/** What an operation with one side adds or removes: a whole runbook, or one step. */
function describeSide(value: unknown, state: "added" | "removed", numberOf: (step: unknown) => number | undefined): Comparison {
  if (isJsonInputObject(value) && !isRunbook(value) && typeof value.type !== "string") return { fields: value, changes: [], steps: [] };
  if (!isRunbook(value)) return { fields: {}, changes: [], steps: [{ state, step: value, number: numberOf(value) }] };
  const { fields, steps } = splitSteps(value);
  return {
    fields: omitFields(fields, BOOKKEEPING_FIELDS),
    changes: [],
    steps: steps.map((step, index) => ({ step, number: index + 1 })),
  };
}

/** What an operation changes, or null when its two sides cannot be matched safely. */
function compareSides(before: unknown, after: unknown, numberOf: (step: unknown) => number | undefined): Comparison | null {
  if (!hasValue(before)) return describeSide(after, "added", numberOf);
  if (!hasValue(after)) return describeSide(before, "removed", numberOf);
  if (!isJsonInputObject(before) || !isJsonInputObject(after)) return null;
  if (isRunbook(before) || isRunbook(after)) return compareRunbooks(before, after);
  const changes = findReviewChanges(before, after);
  if (typeof after.type !== "string") return { fields: {}, changes, steps: [] };
  return { fields: {}, changes: [], steps: [{ state: "changed", step: after, number: numberOf(after), changes }] };
}

/** The part of a step that says what it runs, and the fields it leaves for the rows below. */
function splitSummary(step: JsonInputObject) {
  const names = new Map([["http", ["method", "url"]], ["shell", ["command"]]]).get(String(step.type)) ?? [];
  const shown = names.filter((name) => typeof step[name] === "string" && step[name] !== "");
  if (shown.length === 0) return { summary: "", rest: step };
  return { summary: shown.map((name) => step[name]).join(" "), rest: omitFields(step, new Set(shown)) };
}

function useStepTypeLabel() {
  const { t } = useTranslation();
  return (type: string) => t(`runbooks.runbooks.actionType.${type}`, { defaultValue: readableKey(markHiddenCharacters(type)) });
}

function StepHeading({ step, number, state }: StepChange) {
  const { t } = useTranslation();
  const typeLabel = useStepTypeLabel();
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-[13px] font-medium leading-5">
      <span className="min-w-0 [overflow-wrap:anywhere]">{stepHeading(step, number)}</span>
      {isJsonInputObject(step) && typeof step.type === "string" && <span className="text-xs font-normal text-muted-foreground">{typeLabel(step.type)}</span>}
      {state !== undefined && <Badge variant="secondary" className="py-0">{t(STEP_STATE_KEYS[state])}</Badge>}
    </span>
  );
}

function StepSettings({ step }: { step: unknown }) {
  if (!isJsonInputObject(step)) return hasValue(step) && <StructuredValue value={step} complete />;
  const inHeading = ["title", "type"].filter((name) => typeof step[name] === "string");
  const { summary, rest } = splitSummary(step);
  const rows = omitFields(rest, new Set([...BOOKKEEPING_FIELDS, ...inHeading]));
  return (
    <>
      {summary !== "" && <div className="text-[13px] leading-5"><ExactText text={summary} name={step.type === "shell" ? "command" : "url"} /></div>}
      {hasValue(rows) && <StructuredValue value={rows} complete />}
    </>
  );
}

function StepChangeBody({ change }: { change: StepChange }) {
  const typeLabel = useStepTypeLabel();
  if (change.changes === undefined) return <StepSettings step={change.step} />;
  const label = (path: string, value: unknown) => (path === "type" && typeof value === "string" ? typeLabel(value) : value);
  return (
    <ChangedFields
      changes={change.changes.map(({ path, before, after }) => ({ path, before: label(path, before), after: label(path, after) }))}
    />
  );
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

function ChangedLines({ before, after, name }: { before: string; after: string; name: string }) {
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
    <div className={cn("whitespace-pre-wrap [overflow-wrap:anywhere]", isCodeText(after, name) && "font-mono text-[12px]")}>
      {runs.map(renderRun)}
    </div>
  );
}

function ChangedValue({ path, before, after }: FieldChange) {
  const { t } = useTranslation();
  if (typeof before === "string" && typeof after === "string" && `${before}${after}`.includes("\n")) {
    return <ChangedLines before={before} after={after} name={path} />;
  }
  return (
    <>
      {before !== undefined && (
        <del className={DELETED_CLASS}>
          <span className="sr-only">{t("common.structured.before")}</span>
          <StructuredValue value={before} complete name={path} />
        </del>
      )}
      {after !== undefined && (
        <ins className={INSERTED_CLASS}>
          <span className="sr-only">{t("common.structured.after")}</span>
          <StructuredValue value={after} complete name={path} />
        </ins>
      )}
    </>
  );
}

function ChangedFields({ changes }: { changes: FieldChange[] }) {
  if (changes.length === 0) return null;
  return (
    <dl className="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px] leading-5">
      {changes.map((change) => (
        <div key={change.path} className="contents">
          <dt className="max-w-[11rem] text-muted-foreground [overflow-wrap:anywhere]">{readableKey(markHiddenCharacters(change.path))}</dt>
          <dd className="m-0 min-w-0"><ChangedValue {...change} /></dd>
        </div>
      ))}
    </dl>
  );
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

/** One side with every stored value, bookkeeping fields included. */
function FullSide({ label, value }: { label: string; value: unknown }) {
  const { fields, steps } = isRunbook(value) ? splitSteps(value) : { fields: value, steps: [] };
  return (
    <div className="min-w-0 space-y-2">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      {hasValue(fields) && <StructuredValue value={fields} complete />}
      {steps.map((step, index) => (
        <div key={index} className="min-w-0 space-y-1.5">
          <p className="text-[13px] font-medium leading-5 [overflow-wrap:anywhere]">{stepHeading(step, index + 1)}</p>
          <StructuredValue value={isJsonInputObject(step) && typeof step.title === "string" ? omitFields(step, new Set(["title"])) : step} complete />
        </div>
      ))}
    </div>
  );
}

function ComparisonBody({ comparison, headingShown }: { comparison: Comparison; headingShown: boolean }) {
  const { t } = useTranslation();
  const { fields, changes, order, steps } = comparison;
  return (
    <>
      {hasValue(fields) && <StructuredValue value={fields} complete />}
      <ChangedFields changes={changes} />
      {order !== undefined && (
        <div className="space-y-1.5">
          <p className="text-[13px] font-medium leading-5">{t("common.incidentArtifactsRail.proposal.steps")}</p>
          <StepOrder label={t("common.structured.before")} steps={order.before} />
          <StepOrder label={t("common.structured.after")} steps={order.after} />
        </div>
      )}
      {steps.map((change, index) => (
        <div key={index} className="min-w-0 space-y-1.5">
          {!headingShown && <StepHeading {...change} />}
          <StepChangeBody change={change} />
        </div>
      ))}
    </>
  );
}

/** The step an operation is about, when it touches that step and nothing else. */
function onlyChangedStep(comparison: Comparison | null): StepChange | null {
  if (comparison === null || comparison.steps.length !== 1) return null;
  const [change] = comparison.steps;
  const touchesMore = hasValue(comparison.fields) || comparison.changes.length > 0 || comparison.order !== undefined;
  if (touchesMore || change.state === undefined || !isJsonInputObject(change.step) || !hasTitle(change.step)) return null;
  return change;
}

/** One proposed operation: the step it touches, why, and only what differs, with both sides in full one click away. */
export function ProposedChange({ diff, stepIds, approval }: {
  diff: RunbookAuthoringProposalReview["operationDiffs"][number];
  /** The steps of the proposed runbook in order, which number an operation that holds only its own step. */
  stepIds: string[];
  /** False when the operations can only be approved together. */
  approval: false | { checked: boolean; disabled: boolean; onToggle: () => void };
}) {
  const { t } = useTranslation();
  const { before, after } = diff;
  const hasBefore = hasValue(before);
  const hasAfter = hasValue(after);
  const comparison = compareSides(before, after, (step) => {
    const index = isJsonInputObject(step) && typeof step.id === "string" ? stepIds.indexOf(step.id) : -1;
    return index === -1 ? undefined : index + 1;
  });
  const onlyStep = onlyChangedStep(comparison);
  let heading = <span className="block text-[13px] font-medium leading-5">{readableKey(diff.type)}</span>;
  if (onlyStep !== null) heading = <StepHeading {...onlyStep} />;
  const fullSides = (
    <div className="space-y-4">
      <FullSide label={t("common.structured.before")} value={before} />
      <FullSide label={t("common.structured.after")} value={after} />
    </div>
  );
  return (
    <div className="space-y-2 rounded-xl border border-border px-3 py-2.5">
      <div className="min-w-0">
        {approval === false && heading}
        {approval !== false && (
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={approval.checked}
              disabled={approval.disabled}
              onChange={approval.onToggle}
              aria-label={t("common.incidentArtifactsRail.proposal.approveOperation", { type: diff.type })}
              className="mt-[3.5px] accent-primary"
            />
            {heading}
          </label>
        )}
        <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{markHiddenCharacters(diff.rationale)}</p>
      </div>
      {(hasBefore || hasAfter) && (
        <div className="min-w-0 space-y-3">
          {comparison === null ? fullSides : <ComparisonBody comparison={comparison} headingShown={onlyStep !== null} />}
          {comparison !== null && hasBefore && hasAfter && (
            <details className="min-w-0">
              <summary className="w-fit cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                {t("common.structured.showFullChange")}
              </summary>
              <div className="mt-2">{fullSides}</div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
