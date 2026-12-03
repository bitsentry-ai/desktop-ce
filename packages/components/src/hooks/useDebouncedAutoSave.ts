import { useCallback, useState } from "react";
import { QueryClient, useMutation } from "@tanstack/react-query";
import { z } from "zod";

export const autoSaveStatusSchema = z.enum([
  "idle",
  "saving",
  "saved",
  "error",
]);

export type AutoSaveStatus = z.infer<typeof autoSaveStatusSchema>;

interface Options<T> {
  /** Debounce delay in ms. Defaults to 600. */
  delay?: number;
  /** When false, no save is scheduled. */
  enabled?: boolean;
  /**
   * Compare the value to the last *saved* value to decide whether a save is needed.
   * Defaults to `Object.is` shallow equality on JSON.stringify.
   */
  isEqual?: (a: T, b: T) => boolean;
  /** Validation predicate. If returns a string, save is skipped and the message is exposed as `error`. */
  validate?: (value: T) => string | null;
  /** Re-run validation when external validation inputs change. */
  validationKey?: unknown;
  /** Treat the current value as already persisted when this key changes. */
  baselineKey?: unknown;
}

function createDraft<T>(baselineKey: unknown, saved: T) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  const cancel = () => {
    clearTimeout(timer);
    revision += 1;
  };
  return {
    baselineKey,
    getSaved: () => saved,
    markSaved: (next: T) => {
      saved = next;
    },
    cancel,
    schedule(delay: number, fire: (isCurrent: () => boolean) => void) {
      cancel();
      const queued = revision;
      timer = setTimeout(() => fire(() => queued === revision), delay);
    },
  };
}

/** Call schedule from edit handlers and attach formRef to cancel pending edits on unmount. */
export function useDebouncedAutoSave<T>(
  value: T,
  onSave: (value: T) => Promise<void> | void,
  options: Options<T> = {},
) {
  const { delay = 600, enabled = true, validate, baselineKey } = options;
  const isEqual =
    options.isEqual ??
    ((a: T, b: T) => JSON.stringify(a) === JSON.stringify(b));
  const [client] = useState(() => new QueryClient());
  const [draft, setDraft] = useState(() => createDraft(baselineKey, value));
  if (!Object.is(draft.baselineKey, baselineKey))
    setDraft(createDraft(baselineKey, value));

  const [status, setStatus] = useState<AutoSaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const { mutate } = useMutation(
    {
      scope: { id: "autosave" },
      gcTime: 0,
      networkMode: "always",
      retry: false,
      mutationFn: async (request: { next: T; isCurrent: () => boolean }) => {
        if (
          !enabled ||
          !request.isCurrent() ||
          validate?.(request.next) ||
          isEqual(request.next, draft.getSaved())
        )
          return;
        setStatus("saving");
        try {
          await onSave(request.next);
          draft.markSaved(request.next);
          setStatus("saved");
        } catch (err) {
          setSaveError(err instanceof Error ? err.message : String(err));
          setStatus("error");
        }
      },
    },
    client,
  );
  const schedule = (next: T) => {
    setSaveError(null);
    draft.schedule(delay, (isCurrent) => {
      mutate({ next, isCurrent });
    });
  };
  const formRef = useCallback(
    (node: HTMLElement | null) => {
      if (node === null) draft.cancel();
    },
    [draft],
  );
  let validationError: string | null = null;
  if (enabled) validationError = validate?.(value) || null;
  const error = validationError ?? saveError;
  let visibleStatus = status;
  if (error !== null) visibleStatus = "error";
  else if (status === "error") visibleStatus = "saved";
  return {
    status: visibleStatus,
    error,
    schedule,
    cancel: draft.cancel,
    formRef,
  } as const;
}
