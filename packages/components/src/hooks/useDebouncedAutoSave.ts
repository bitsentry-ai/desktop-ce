import { useCallback, useRef, useState } from "react";
import { z } from "zod";

export const autoSaveStatusSchema = z.enum([
  "idle",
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

function equalDrafts<T>(a: T, b: T) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function saveDraft<T>(save: Options<T>["onSave"], next: T) {
  try {
    await save(next);
    return null;
  } catch (reason) {
    return reason instanceof Error ? reason.message : String(reason);
  }
}

/** Call schedule(next) from edit handlers and attach ref to the editing area. */
export function useDebouncedAutoSave<T>({
  value, onSave, delay = 600, enabled = true, validate, baselineKey,
  isEqual = equalDrafts,
}: Options<T>) {
  const [baseline, setBaseline] = useState({ key: baselineKey, value });
  const [status, setStatus] = useState<AutoSaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saving = useRef(false);
  const pending = useRef<(() => Promise<void>) | null>(null);
  const active = useRef<typeof baseline | null>(null);
  const lastSaved = useRef({ baseline, value });
  if (!Object.is(baseline.key, baselineKey)) {
    setBaseline({ key: baselineKey, value });
    setError(null);
    setStatus("idle");
  }

  const cancel = useCallback(() => {
    clearTimeout(timer.current);
    pending.current = null;
    active.current = null;
  }, []);
  const ref = useCallback((node: HTMLElement | null) => {
    if ((node === null || !enabled) && active.current === baseline) cancel();
  }, [baseline, cancel, enabled]);

  async function saveLatest(next: T): Promise<void> {
    pending.current = async () => {
      if (!enabled || active.current !== baseline) return;
      const saved = lastSaved.current.baseline === baseline ? lastSaved.current.value : baseline.value;
      if (isEqual(next, saved)) return;
      setStatus("saving");
      const failure = await saveDraft(onSave, next);
      if (failure === null) lastSaved.current = { baseline, value: next };
      if (active.current === baseline) {
        setError(failure);
        setStatus(failure === null ? "saved" : "error");
      }
    };
    if (saving.current) return;
    saving.current = true;
    while (pending.current !== null) {
      const request = pending.current;
      pending.current = null;
      await request();
    }
    saving.current = false;
  }

  function schedule(next: T) {
    cancel();
    if (!enabled) return;
    const issue = validate?.(next) || null;
    setError(issue);
    if (issue !== null) {
      setStatus("error");
      return;
    }
    setStatus((previous) => previous === "error" ? "saved" : previous);
    active.current = baseline;
    timer.current = setTimeout(() => { void saveLatest(next); }, delay);
  }

  return { status, error, schedule, cancel, ref } as const;
}
