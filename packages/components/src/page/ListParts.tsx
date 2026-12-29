import type { ReactNode } from "react";
import { Search } from "lucide-react";
import { cn } from "../lib/utils";
import { LIST_GROUP_HEADING_CLASS } from "./page-classes";

type GlyphTone = "neutral" | "brand" | "success" | "warning" | "attention" | "danger";

const GLYPH_TONE_CLASS: Record<GlyphTone, string> = {
  neutral: "border border-border bg-background text-muted-foreground",
  brand: "bg-primary/10 text-primary",
  success: "bg-success/10 text-[hsl(var(--success-text))]",
  warning: "bg-warning/10 text-[hsl(var(--warning-text))]",
  attention: "bg-[hsl(var(--attention)/0.12)] text-[hsl(var(--attention-text))]",
  danger: "bg-destructive/10 text-[hsl(var(--destructive-text))]",
};

/** The small rounded tile at the start of a list row. A filled colour says what state the row is in; a row with nothing to report gets an outline only, so colour always means something. */
export function RowGlyph({
  tone = "neutral",
  children,
  className,
}: {
  tone?: GlyphTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-[10px] [&_svg]:size-4",
        GLYPH_TONE_CLASS[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

/** A run of list rows under a small heading, such as the incidents of one week. */
export function ListGroup({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={label}>
      <h2 className={LIST_GROUP_HEADING_CLASS}>{label}</h2>
      <div className="flex flex-col gap-0.5">{children}</div>
    </section>
  );
}

const SEARCH_ICON_CLASS =
  "pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted-foreground";

const SEARCH_SIZE_CLASS = {
  regular: "h-10 rounded-xl pl-10 text-sm",
  compact: "h-8 rounded-lg pl-8 text-[13px]",
};

const SEARCH_INPUT_CLASS =
  "w-full border border-[hsl(var(--field-border))] bg-background pr-3 text-foreground outline-none transition-colors placeholder:text-muted-foreground hover:border-[hsl(var(--field-border-hover))] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 max-sm:h-11";

/**
 * The search field of a list. It only reports what was typed; the page filters its own rows. `compact` is the
 * small field that sits on the list's first heading row, for a page whose top is taken by something else.
 */
export function SearchField({
  value,
  onChange,
  label,
  compact = false,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("relative", className)}>
      <Search
        size={compact ? 14 : 16}
        aria-hidden="true"
        className={cn(SEARCH_ICON_CLASS, compact ? "left-2.5" : "left-3.5")}
      />
      <input
        type="search"
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        aria-label={label}
        placeholder={label}
        className={cn(
          SEARCH_INPUT_CLASS,
          SEARCH_SIZE_CLASS[compact ? "compact" : "regular"],
        )}
      />
    </div>
  );
}
