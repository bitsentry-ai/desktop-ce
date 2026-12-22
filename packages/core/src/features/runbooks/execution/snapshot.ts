import type { JsonInputObject } from "../../../shared/json";
import type { SecureRedactor } from "../redactor";
import type { TemplateStepOutputRecord } from "../resolver";
import type { RunbookExecutionSnapshot, RunbookExecutionSnapshotStep } from "../runbooks.schemas";
import {
  bumpExecutionSnapshotVersion,
  markExecutionInterrupted,
} from "./reducer";

type ExecutionRedactorLike = Pick<SecureRedactor, "redact" | "redactString">;

function recordOrUndefined<T extends JsonInputObject>(
  value: T | undefined,
): T | undefined {
  if (value === undefined) return undefined;
  return { ...value };
}

function cloneExecutionStep(
  step: RunbookExecutionSnapshotStep,
): RunbookExecutionSnapshotStep {
  return {
    ...step,
    input: recordOrUndefined(step.input),
    metadata: recordOrUndefined(step.metadata),
    structuredOutput: recordOrUndefined(step.structuredOutput),
    streamDeltas: step.streamDeltas?.map((delta) => ({ ...delta })),
  };
}

export function cloneExecutionSnapshot(snapshot: null): null;
export function cloneExecutionSnapshot<T extends RunbookExecutionSnapshot>(
  snapshot: T,
): T;
export function cloneExecutionSnapshot(
  snapshot: RunbookExecutionSnapshot | null,
): RunbookExecutionSnapshot | null {
  if (snapshot === null) return null;

  return {
    ...snapshot,
    parameterValues: recordOrUndefined(snapshot.parameterValues),
    triggerContext: recordOrUndefined(snapshot.triggerContext),
    steps: snapshot.steps.map(cloneExecutionStep),
  };
}

export interface CachedRedactedExecutionStep {
  readonly source: RunbookExecutionSnapshotStep;
  readonly status: RunbookExecutionSnapshotStep["status"];
  readonly completedAt?: string;
  readonly error?: string;
  readonly output?: string;
  readonly metadata?: RunbookExecutionSnapshotStep["metadata"];
  readonly structuredOutput?: RunbookExecutionSnapshotStep["structuredOutput"];
  readonly input?: RunbookExecutionSnapshotStep["input"];
  readonly streamDeltas?: RunbookExecutionSnapshotStep["streamDeltas"];
  readonly redacted: RunbookExecutionSnapshotStep;
}

function isTerminalStepStatus(status: RunbookExecutionSnapshotStep["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isCacheEntryFresh(
  cached: CachedRedactedExecutionStep,
  step: RunbookExecutionSnapshotStep,
): boolean {
  return (
    cached.source === step &&
    cached.status === step.status &&
    cached.completedAt === step.completedAt &&
    cached.error === step.error &&
    cached.output === step.output &&
    cached.metadata === step.metadata &&
    cached.structuredOutput === step.structuredOutput &&
    cached.input === step.input &&
    cached.streamDeltas === step.streamDeltas
  );
}

function freezeValue(value: unknown): void {
  if (typeof value !== "object" || value === null || ArrayBuffer.isView(value) || Object.isFrozen(value)) return;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) freezeValue(item);
    return;
  }
  for (const nested of Object.values(value)) freezeValue(nested);
}

function redactStepWithCache(
  step: RunbookExecutionSnapshotStep,
  index: number,
  redactor: ExecutionRedactorLike,
  cache: Map<number, CachedRedactedExecutionStep> | undefined,
): RunbookExecutionSnapshotStep {
  if (cache !== undefined && isTerminalStepStatus(step.status)) {
    const cached = cache.get(index);
    if (cached !== undefined && isCacheEntryFresh(cached, step)) {
      return cached.redacted;
    }
    const redacted = redactor.redact(step);
    freezeValue(redacted);
    cache.set(index, {
      source: step,
      status: step.status,
      completedAt: step.completedAt,
      error: step.error,
      output: step.output,
      metadata: step.metadata,
      structuredOutput: step.structuredOutput,
      input: step.input,
      streamDeltas: step.streamDeltas,
      redacted,
    });
    return redacted;
  }
  return redactor.redact(step);
}

export function createExecutionBoundarySnapshot(
  snapshot: RunbookExecutionSnapshot,
  redactedParameterValues: Record<string, string>,
  redactor: ExecutionRedactorLike,
  redactedStepCache?: Map<number, CachedRedactedExecutionStep>,
): RunbookExecutionSnapshot {
  const envelope = redactor.redact({
    ...snapshot,
    parameterValues: redactedParameterValues,
    steps: [] as RunbookExecutionSnapshotStep[],
  });
  envelope.steps = snapshot.steps.map((step, index) =>
    redactStepWithCache(step, index, redactor, redactedStepCache),
  );
  return envelope;
}

export function createClaimedRunningSnapshot<T extends RunbookExecutionSnapshot>(
  snapshot: T,
  claimedAt: string,
): T {
  const next = cloneExecutionSnapshot(snapshot);
  next.status = "running";
  next.lastActivityAt = claimedAt;
  bumpExecutionSnapshotVersion(next);
  return next;
}

export function createInterruptedExecutionSnapshot<T extends RunbookExecutionSnapshot>(
  snapshot: T,
  input: {
    completedAt: string;
    completionReason?: NonNullable<RunbookExecutionSnapshot["completionReason"]>;
    errorMessage: string;
    includePendingStep?: boolean;
    status?: T["status"];
  },
): T {
  const next = cloneExecutionSnapshot(snapshot);
  markExecutionInterrupted(next, {
    completedAt: input.completedAt,
    completionReason: input.completionReason ?? "app_shutdown",
    errorMessage: input.errorMessage,
    includePendingStep: input.includePendingStep,
  });
  if (input.status !== undefined) {
    next.status = input.status;
  }
  bumpExecutionSnapshotVersion(next);
  return next;
}

export function buildExecutionContextFromSnapshot(
  snapshot: Pick<RunbookExecutionSnapshot, "steps">,
): TemplateStepOutputRecord[] {
  return snapshot.steps.map((step) => ({
    actionId: step.actionId,
    order: step.order,
    status: step.status,
    input: step.input,
    output: step.output,
    error: step.error,
    exitCode: step.exitCode,
    statusCode: step.statusCode,
    metadata: step.metadata,
    structuredOutput: step.structuredOutput,
  }));
}

export function addStepTemplateWarnings(
  redactor: ExecutionRedactorLike,
  step: Pick<RunbookExecutionSnapshotStep, "metadata">,
  warnings: string[],
): void {
  if (warnings.length === 0) {
    return;
  }

  const metadata = step.metadata ?? {};
  let existingWarnings: string[] = [];
  if (Array.isArray(metadata.templateWarnings)) {
    existingWarnings = metadata.templateWarnings.filter(
      (item): item is string => typeof item === "string",
    );
  }

  step.metadata = redactor.redact({
    ...metadata,
    templateWarnings: [...existingWarnings, ...warnings],
  });
}

export function mergeStepMetadata(
  redactor: ExecutionRedactorLike,
  existingMetadata: RunbookExecutionSnapshotStep["metadata"],
  nextMetadata: unknown,
): RunbookExecutionSnapshotStep["metadata"] {
  if (
    nextMetadata === null ||
    typeof nextMetadata !== "object" ||
    Array.isArray(nextMetadata)
  ) {
    return existingMetadata;
  }

  return redactor.redact({
    ...existingMetadata,
    ...nextMetadata,
  });
}

export function redactExecutionString(
  redactor: ExecutionRedactorLike,
  value: string,
): string {
  return redactor.redactString(value);
}

export function extractFiniteNumericMetadataValue(
  metadata: JsonInputObject | undefined,
  key: string,
): number | undefined {
  const value = metadata?.[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}
