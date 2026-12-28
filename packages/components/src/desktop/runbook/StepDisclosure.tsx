import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/utils";

/**
 * A closed-by-default group inside an open runbook step: a chevron, its label, and the fields it hides. `hint` names
 * what is inside while it is closed, and `keepOpen` stops it from hiding a field with an error.
 */
export function StepDisclosure({ label, hint, labelClassName, initiallyOpen, keepOpen = false, children }: {
  label: string;
  hint?: string;
  labelClassName: string;
  initiallyOpen: boolean;
  keepOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen || keepOpen);
  return (
    <details open={open} onToggle={(event) => { setOpen(event.currentTarget.open); }}>
      <summary
        onClick={(event) => { if (open && keepOpen) event.preventDefault(); }}
        className={cn("flex w-fit cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden", labelClassName)}
      >
        <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        {label}
        {!open && hint !== undefined && <span className="ml-1 font-normal text-muted-foreground">{hint}</span>}
      </summary>
      {children}
    </details>
  );
}
