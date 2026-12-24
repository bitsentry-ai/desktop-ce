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
