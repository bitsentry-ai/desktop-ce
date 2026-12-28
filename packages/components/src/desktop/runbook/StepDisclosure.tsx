import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/utils";

/** A closed-by-default group inside an open runbook step: a chevron, its label, and the fields it hides. */
export function StepDisclosure({ label, labelClassName, initiallyOpen, children }: {
  label: string;
  labelClassName: string;
  initiallyOpen: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details open={open} onToggle={(event) => { setOpen(event.currentTarget.open); }}>
      <summary className={cn("flex w-fit cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden", labelClassName)}>
        <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        {label}
      </summary>
      {children}
    </details>
  );
}
