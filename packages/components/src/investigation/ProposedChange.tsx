import { isJsonInputObject, type JsonInputObject } from "@bitsentry-ce/core/shared/json";
import { useTranslation } from "@bitsentry-ce/i18n";

import type { RunbookAuthoringProposalReview } from "../services/contracts";
import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { findChanges, omitFields } from "../runbook/field-changes";
import { readableKey } from "../runbook/recordTable";
import { ChangedFields, StepFields, useStepTypeLabel } from "../runbook/StepFields";
import { StructuredValue } from "../runbook/StructuredValue";
import { Badge } from "../ui/badge";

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
  /** The old step, when only what differs from it shows. */
  before?: JsonInputObject;
}

interface Comparison {
  /** Runbook fields to show whole, for a runbook that has no old side. */
  fields: JsonInputObject;
  /** Both sides of the runbook fields, when they differ. */
  changed?: { before: JsonInputObject; after: JsonInputObject };
  order?: { before: JsonInputObject[]; after: JsonInputObject[] };
  steps: StepChange[];
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

const withoutBookkeeping = (value: JsonInputObject) => omitFields(value, BOOKKEEPING_FIELDS);

/** Both sides without the fields that no reviewer decides on, or undefined when the rest is the same. */
function reviewSides(before: JsonInputObject, after: JsonInputObject) {
  const sides = { before: withoutBookkeeping(before), after: withoutBookkeeping(after) };
  return findChanges(sides.before, sides.after).length > 0 ? sides : undefined;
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
    return reviewSides(oldStep, step) === undefined ? [] : [{ state: "changed", step, number: index + 1, before: oldStep }];
  });
  const removed = [...oldSteps].flatMap(([id, step], index): StepChange[] =>
    (currentSteps.has(id) ? [] : [{ state: "removed", step, number: index + 1 }]));
  return {
    fields: {},
    changed: reviewSides(old.fields, current.fields),
    order: reordered ? { before: [...oldSteps.values()], after: [...currentSteps.values()] } : undefined,
    steps: [...steps, ...removed],
  };
}

/** What an operation with one side adds or removes: a whole runbook, or one step. */
function describeSide(value: unknown, state: "added" | "removed", numberOf: (step: unknown) => number | undefined): Comparison {
  if (isJsonInputObject(value) && !isRunbook(value) && typeof value.type !== "string") return { fields: value, steps: [] };
  if (!isRunbook(value)) return { fields: {}, steps: [{ state, step: value, number: numberOf(value) }] };
  const { fields, steps } = splitSteps(value);
  return {
    fields: withoutBookkeeping(fields),
    steps: steps.map((step, index) => ({ step, number: index + 1 })),
  };
}

/** What an operation changes, or null when its two sides cannot be matched safely. */
function compareSides(before: unknown, after: unknown, numberOf: (step: unknown) => number | undefined): Comparison | null {
  if (!hasValue(before)) return describeSide(after, "added", numberOf);
  if (!hasValue(after)) return describeSide(before, "removed", numberOf);
  if (!isJsonInputObject(before) || !isJsonInputObject(after)) return null;
  if (isRunbook(before) || isRunbook(after)) return compareRunbooks(before, after);
  if (typeof after.type !== "string") return { fields: {}, changed: reviewSides(before, after), steps: [] };
  return { fields: {}, steps: [{ state: "changed", step: after, number: numberOf(after), before }] };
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

function StepBody({ step, before }: StepChange) {
  if (!isJsonInputObject(step)) return hasValue(step) && <StructuredValue value={step} complete />;
  return <StepFields step={withoutBookkeeping(step)} before={before && withoutBookkeeping(before)} />;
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
  const { fields, changed, order, steps } = comparison;
  return (
    <>
      {hasValue(fields) && <StructuredValue value={fields} complete />}
      {changed !== undefined && <ChangedFields {...changed} />}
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
          <StepBody {...change} />
        </div>
      ))}
    </>
  );
}

/** The step an operation is about, when it touches that step and nothing else. */
function onlyChangedStep(comparison: Comparison | null): StepChange | null {
  if (comparison === null || comparison.steps.length !== 1) return null;
  const [change] = comparison.steps;
  const touchesMore = hasValue(comparison.fields) || comparison.changed !== undefined || comparison.order !== undefined;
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
