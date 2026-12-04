import { useCallback, useRef, useState } from "react";
import { z } from "zod";

export const autoSaveStatusSchema = z.enum([
  "idle",
  "pending",
  "saving",
  "saved",
  "error",
]);

export type AutoSaveStatus = z.infer<typeof autoSaveStatusSchema>;

interface Options<T> {
  value: T;
  onSave: (value: T) => Promise<void> | void;
  delay?: number;
  enabled?: boolean;
  isEqual?: (a: T, b: T) => boolean;
  validate?: (value: T) => string | null;
}

interface PendingSave<T> {
  value: T;
  baseline: T;
  onSave: Options<T>["onSave"];
  enabled: boolean;
  isEqual: (a: T, b: T) => boolean;
  cancelled: boolean;
}

interface SaveController<T> {
  baselineValue: T;
  resetBaseline: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  pending: PendingSave<T> | null;
  active: PendingSave<T> | null;
  saving: boolean;
}

function equalDrafts<T>(a: T, b: T) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

async function saveRequest<T>(controller: SaveController<T>, request: PendingSave<T>, setError: (error: string | null) => void, setStatus: (status: AutoSaveStatus) => void) {
  if (request.cancelled) return;
  if (!request.enabled) {
    setStatus("idle");
    return;
  }
  let equal = false;
  let failure: string | null = null;
  try {
    equal = request.isEqual(request.value, request.baseline);
  } catch (reason) {
    failure = errorMessage(reason);
  }
  if (failure === null && equal) {
    setError(null);
    setStatus("saved");
    return;
  }
  if (failure === null) {
    setStatus("saving");
    try {
      await request.onSave(request.value);
    } catch (reason) {
      failure = errorMessage(reason);
    }
  }
  if (request.cancelled) return;
  if (failure === null) controller.baselineValue = request.value;
  setError(failure);
  setStatus(failure === null ? "saved" : "error");
}

async function drain<T>(controller: SaveController<T>, setError: (error: string | null) => void, setStatus: (status: AutoSaveStatus) => void) {
  if (controller.saving) return;
  controller.saving = true;
  try {
    while (controller.pending !== null) {
      const request = controller.pending;
      controller.pending = null;
      controller.active = request;
      await saveRequest(controller, request, setError, setStatus);
    }
  } finally {
    controller.active = null;
    controller.saving = false;
  }
}

function validationIssue<T>(validate: Options<T>["validate"], value: T): string | null {
  try {
    return validate?.(value) ?? null;
  } catch (reason) {
    return errorMessage(reason);
  }
}

/** Schedule edits from their handlers. A pending save finishes with the options from its last schedule call, including after unmount. The returned `error` is the latest validation or save failure; `saveError` excludes validation failures. */
export function useDebouncedAutoSave<T>({
  value, onSave, delay = 600, enabled = true, validate,
  isEqual = equalDrafts,
}: Options<T>) {
  const [status, setStatus] = useState<AutoSaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<"validation" | "save" | null>(null);
  const setErrorState = useCallback((next: string | null, kind: "validation" | "save" = "save") => {
    setError(next);
    setErrorKind(next === null ? null : kind);
  }, []);
  const controller = useRef<SaveController<T>>({
    baselineValue: value,
    resetBaseline: false,
    timer: undefined,
    pending: null,
    active: null,
    saving: false,
  });

  const cancel = useCallback(() => {
    const current = controller.current;
    clearTimeout(current.timer);
    current.timer = undefined;
    current.pending = null;
    if (current.active !== null) current.active.cancelled = true;
    current.resetBaseline = true;
    setErrorState(null);
    setStatus("idle");
  }, [setErrorState]);

  const schedule = useCallback((next: T) => {
    const current = controller.current;
    clearTimeout(current.timer);
    current.timer = undefined;
    current.pending = null;
    if (current.resetBaseline) {
      current.baselineValue = value;
      current.resetBaseline = false;
    }
    if (!enabled) {
      setErrorState(null);
      setStatus("idle");
      return;
    }
    const issue = validationIssue(validate, next);
    setErrorState(issue, "validation");
    if (issue !== null) {
      setStatus("error");
      return;
    }
    setStatus("pending");
    current.pending = { value: next, baseline: current.baselineValue, onSave, enabled, isEqual, cancelled: false };
    current.timer = setTimeout(() => { void drain(current, setErrorState, setStatus); }, delay);
  }, [delay, enabled, isEqual, onSave, setErrorState, validate, value]);

  const saveError = errorKind === "save" ? error : null;
  return { status, error, saveError, schedule, cancel };
}
