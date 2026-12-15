import { ChevronRight } from "lucide-react";
import { RunOutputBlock } from "../RunOutputBlock";

/** A labelled block of run data, such as a step's input, closed until the reader opens it. */
export function RunDetailDisclosure({ label, value }: { label: string; value: string }) {
  return (
    <details className="group min-w-0">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />
        {label}
      </summary>
      <div className="mt-2">
        <RunOutputBlock value={value} emptyMessage="" />
      </div>
    </details>
  );
}
