import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import { markHiddenCharacters } from "../../lib/mark-hidden-characters";

/** The spinner a Results list or run shows while it loads. */
export function LoadingState({ message }: { message: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-24 text-center text-muted-foreground">
      <Loader2 size={28} className="animate-spin opacity-60" />
      <p className="text-sm">{message}</p>
    </div>
  );
}

/** What a Results list or run shows when it could not load: what failed, the reason, and a way to try again. */
export function FetchErrorState({
  title,
  error,
  onRetry,
}: {
  title: string;
  error: Error | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div role="alert" className="flex flex-col items-center justify-center gap-3 py-24 text-center text-muted-foreground">
      <AlertCircle size={34} className="text-destructive opacity-80" />
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {error !== null && <p className="max-w-md text-xs">{markHiddenCharacters(error.message)}</p>}
      </div>
      <button
        onClick={onRetry}
        className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-muted"
      >
        <RefreshCw size={14} />
        {t("common.actions.tryAgain")}
      </button>
    </div>
  );
}

/** What an open run shows when its transcript could not load: the reason, and a way to try again. */
export function ExecutionErrorBanner({
  error,
  onRetry,
}: {
  error: Error | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();

  if (error === null) {
    return null;
  }

  return (
    <div className="flex shrink-0 items-start gap-3 border-b border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive">
      <AlertCircle size={16} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {t("runbooks.results.failedToLoadExecution")}
        </p>
        <p className="mt-1 break-words text-xs">{markHiddenCharacters(error.message)}</p>
      </div>
      <button
        onClick={onRetry}
        className="flex shrink-0 items-center gap-1.5 rounded-md border border-destructive/30 px-2 py-1 text-xs text-destructive transition-colors hover:bg-destructive/10"
      >
        <RefreshCw size={14} />
        {t("common.actions.tryAgain")}
      </button>
    </div>
  );
}
