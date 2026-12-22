// i18n-ignore-file -- scripted demo content for product tour preview
import type { ReactNode } from "react";
import { AlertCircle, Bot, Globe, Terminal, type LucideIcon } from "lucide-react";
import Navbar from "../../layout/Navbar";
import TopBar from "../../layout/TopBar";
import { cn } from "../../lib/utils";

type TourActionType = "shell" | "llm" | "http" | "external_source";
interface TourActionMeta {
  label: string;
  icon: LucideIcon;
}

const TOUR_ACTION_META: Record<TourActionType, TourActionMeta> = {
  shell: { label: "Shell", icon: Terminal },
  llm: { label: "AI", icon: Bot },
  http: { label: "HTTP", icon: Globe },
  external_source: { label: "External Source", icon: AlertCircle },
};

export function getTourActionMeta(type: TourActionType): TourActionMeta {
  return TOUR_ACTION_META[type];
}

const TOUR_ACTION_TYPES: readonly TourActionType[] = ["shell", "llm", "http", "external_source"];

export function TourPreviewShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-screen overflow-hidden">
      <Navbar />
      <div className="flex flex-1 flex-col overflow-hidden">
        <TopBar />
        {children}
      </div>
    </div>
  );
}

export function TourActionTypeGrid({
  selected,
  dataTour,
  compact = false,
}: {
  selected: TourActionType;
  dataTour: string;
  compact?: boolean;
}) {
  return (
    <div data-tour={dataTour} className="grid grid-cols-4 gap-1.5">
      {TOUR_ACTION_TYPES.map((type) => {
        const { label, icon: Icon } = TOUR_ACTION_META[type];
        const active = type === selected;
        let stateClass = "border-border text-muted-foreground";
        if (active) {
          stateClass =
            compact ? "border-primary/50 bg-primary/10 text-primary font-medium" : "border-primary bg-primary/5 text-foreground";
        }
        return (
          <button
            key={type}
            className={cn(
              "flex flex-col items-center rounded-lg border px-2 py-2 transition-colors",
              compact ? "gap-1 text-[10px]" : "gap-1.5 text-xs",
              stateClass,
            )}
          >
            <Icon size={compact ? 14 : 13} />
            {label}
          </button>
        );
      })}
    </div>
  );
}

export function TourField({
  label,
  value,
  type = "text",
  dataTour,
  muted = false,
  mono = false,
  help,
}: {
  label: string;
  value: string;
  type?: string;
  dataTour?: string;
  muted?: boolean;
  mono?: boolean;
  help?: ReactNode;
}) {
  return (
    <label data-tour={dataTour} className="block space-y-1.5">
      <span
        className={cn(
          "block",
          muted ? "text-[10px] font-medium uppercase text-muted-foreground" : "text-sm text-muted-foreground",
        )}
      >
        {label}
      </span>
      <input
        readOnly
        type={type}
        value={value}
        className={cn(
          "w-full border border-border px-3 py-2 outline-none",
          muted ? "rounded-lg bg-muted/30" : "rounded-md bg-background",
          mono ? "font-mono text-xs" : "text-sm",
        )}
      />
      {help}
    </label>
  );
}
