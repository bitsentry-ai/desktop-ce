import type { KeyboardEvent } from "react";
import { cn } from "../lib/utils";

function nextIndex(key: string, index: number, count: number): number | null {
  if (key === "ArrowRight" || key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowLeft" || key === "ArrowUp") return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

interface UsageSegmentedProps<Value extends string> {
  label: string;
  value: Value;
  options: ReadonlyArray<{ value: Value; label: string }>;
  onChange: (value: Value) => void;
  size?: "regular" | "small";
  /** The name Help tours find this group by. */
  tourId?: string;
}

/**
 * A row of mutually exclusive choices, such as the range or the view, read as one radio group: one tab stop on the
 * chosen option, and the arrow keys, Home and End choose another.
 */
export function UsageSegmented<Value extends string>({
  label,
  value,
  options,
  onChange,
  size = "regular",
  tourId,
}: UsageSegmentedProps<Value>) {
  const selectedIndex = options.findIndex((option) => option.value === value);
  const tabStop = Math.max(0, selectedIndex);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = nextIndex(event.key, index, options.length);
    const option = next === null ? undefined : options[next];
    if (next === null || option === undefined) return;
    event.preventDefault();
    const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    radios?.[next]?.focus();
    if (option.value !== value) onChange(option.value);
  };
  return (
    <div role="radiogroup" aria-label={label} data-tour={tourId} className="inline-flex gap-0.5 rounded-lg bg-muted p-0.5">
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={index === tabStop ? 0 : -1}
            onKeyDown={(event) => {
              onKeyDown(event, index);
            }}
            onClick={() => {
              if (!selected) onChange(option.value);
            }}
            className={cn(
              "inline-flex items-center whitespace-nowrap rounded-md font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
              size === "small" ? "h-6 px-2 text-xs" : "h-7 px-2.5 text-xs max-sm:h-9",
              selected && "bg-card text-foreground shadow-[0_1px_2px_hsl(var(--shadow-color)/0.08)]",
              !selected && "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
