import { useCallback, useRef, useState, useSyncExternalStore } from "react";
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
  baselineKey?: unknown;
}

interface PendingSave<T> {
  value: T;
  baselineKey: unknown;
  generation: number;
}

interface SaveController<T> {
  baselineKey: unknown;
  baselineValue: T;
  lastSavedKey: unknown;
  lastSavedValue: T;
  onSave: Options<T>["onSave"];
  enabled: boolean;
  isEqual: (a: T, b: T) => boolean;
  validate: Options<T>["validate"];
  delay: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  pending: PendingSave<T> | null;
  saving: boolean;
  generation: number;
}

function equalDrafts<T>(a: T, b: T) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function validationIssue<T>(controller: SaveController<T>, value: T) {
  try {
    const validate = controller.validate;
    if (validate === undefined) return null;
    return validate(value);
  } catch (reason) {
    return errorMessage(reason);
  }
}

async function saveRequest<T>(controller: SaveController<T>, request: PendingSave<T>, setError: (error: string | null) => void, setStatus: (status: AutoSaveStatus) => void) {
  if (controller.generation !== request.generation) return;
  if (!controller.enabled) {
    setStatus("idle");
    return;
  }
  let saved = controller.baselineValue;
  if (Object.is(controller.lastSavedKey, request.baselineKey)) saved = controller.lastSavedValue;
  let equal = false;
  let failure: string | null = null;
  try {
    equal = controller.isEqual(request.value, saved);
  } catch (reason) {
    failure = errorMessage(reason);
  }
  if (failure === null && equal) {
    setStatus("saved");
    return;
  }
  if (failure === null) {
    setStatus("saving");
    try {
      await controller.onSave(request.value);
      if (Object.is(controller.baselineKey, request.baselineKey)) {
        controller.lastSavedKey = request.baselineKey;
        controller.lastSavedValue = request.value;
      }
    } catch (reason) {
      failure = errorMessage(reason);
    }
  }
  if (controller.generation !== request.generation) return;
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
      await saveRequest(controller, request, setError, setStatus);
    }
  } finally {
    controller.saving = false;
  }
}

/** Schedule edits from their handlers. A pending save finishes with the latest options, including after unmount. */
export function useDebouncedAutoSave<T>({
  value, onSave, delay = 600, enabled = true, validate, baselineKey,
  isEqual = equalDrafts,
}: Options<T>) {
  const [baseline, setBaseline] = useState({ key: baselineKey, value });
  const [status, setStatus] = useState<AutoSaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<SaveController<T>>({
    baselineKey,
    baselineValue: value,
    lastSavedKey: baselineKey,
    lastSavedValue: value,
    onSave,
    enabled,
    isEqual,
    validate,
    delay,
    timer: undefined,
    pending: null,
    saving: false,
    generation: 0,
  });
  useSyncExternalStore(useCallback(() => {
    if (!Object.is(controller.current.baselineKey, baselineKey)) {
      controller.current.generation += 1;
      clearTimeout(controller.current.timer);
      controller.current.timer = undefined;
      controller.current.pending = null;
      controller.current.baselineKey = baselineKey;
      controller.current.baselineValue = value;
      controller.current.lastSavedKey = baselineKey;
      controller.current.lastSavedValue = value;
    }
    controller.current.onSave = onSave;
    controller.current.enabled = enabled;
    controller.current.isEqual = isEqual;
    controller.current.validate = validate;
    controller.current.delay = delay;
    return () => {};
  }, [baselineKey, controller, delay, enabled, isEqual, onSave, validate, value]), () => null, () => null);

  const cancel = useCallback(() => {
    controller.current.generation += 1;
    clearTimeout(controller.current.timer);
    controller.current.timer = undefined;
    controller.current.pending = null;
    setError(null);
    setStatus("idle");
  }, [controller]);

  if (!Object.is(baseline.key, baselineKey)) {
    setBaseline({ key: baselineKey, value });
    setError(null);
    setStatus("idle");
  }

  const schedule = useCallback((next: T) => {
    clearTimeout(controller.current.timer);
    controller.current.timer = undefined;
    controller.current.pending = null;
    if (!controller.current.enabled) {
      setError(null);
      setStatus("idle");
      return;
    }
    const issue = validationIssue(controller.current, next);
    setError(issue);
    if (issue !== null) {
      setStatus("error");
      return;
    }
    setStatus("pending");
    controller.current.pending = { value: next, baselineKey: controller.current.baselineKey, generation: controller.current.generation };
    controller.current.timer = setTimeout(() => { void drain(controller.current, setError, setStatus); }, controller.current.delay);
  }, [controller]);

  return { status, error, schedule, cancel } as const;
}
