import React, { useSyncExternalStore } from "react";
import { Check, Play } from "lucide-react";
import { getTours, tourIdSchema, type TourDefinition, type TourId } from "./tour-definitions";
import {
  completedTourIds,
  getTourProgressSnapshot,
  startTourDefinition,
  subscribeToTourProgress,
} from "./useTour";
import { useTranslation } from "@bitsentry-ce/i18n";

/** A titled set of tours in the Help section, for example "Getting started". */
export interface HelpTourGroup {
  id: string;
  title: string;
  tours: readonly TourDefinition[];
}

interface TourRowProps {
  tour: TourDefinition;
  completed: boolean;
  navigate?: (path: string) => void;
}

const TourRow: React.FC<TourRowProps> = ({ tour, completed, navigate }) => {
  const { t } = useTranslation();

  const handleClick = () => {
    void startTourDefinition(tour, { force: true, navigate });
  };

  return (
    <li>
      <button
        type="button"
        onClick={handleClick}
        aria-label={`${t(completed ? "common.helpSection.replay" : "common.helpSection.start")}: ${tour.label}`}
        className="flex min-h-11 w-full items-center gap-4 px-6 py-2 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">{tour.label}</span>
          {tour.description !== undefined && (
            <span className="block text-xs leading-5 text-muted-foreground">{tour.description}</span>
          )}
        </span>
        {completed && (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <Check size={12} aria-hidden="true" />
            {t("common.helpSection.done")}
          </span>
        )}
        <Play size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
};

interface HelpSectionProps {
  /** Router navigate function — needed for page-specific tours. */
  navigate?: (path: string) => void;
  /** The tours to list, grouped. Defaults to the Desktop tours. */
  groups?: readonly HelpTourGroup[];
}

// Display order is decoupled from the tours record so reordering these lists
// doesn't require touching tour-definitions, and adding a new tour doesn't
// silently slot it in wherever Object.keys happens to put it.
const GETTING_STARTED: readonly TourId[] = [tourIdSchema.enum.main, "codingAgents", "settings", "shortcuts", "usage"];
const INVESTIGATE_TOURS: readonly TourId[] = ["incidents", "results"];
const AUTOMATE_TOURS: readonly TourId[] = ["runbooks", "runbookCreation"];
const CONNECT_TOURS: readonly TourId[] = ["connectors", "dataSources", "mcp"];

function desktopTourGroups(t: ReturnType<typeof useTranslation>["t"]): HelpTourGroup[] {
  const tours = getTours(t);
  const pick = (ids: readonly TourId[]) => ids.map((id) => tours[id]);
  return [
    { id: "getting-started", title: t("common.helpSection.gettingStarted"), tours: pick(GETTING_STARTED) },
    { id: "investigate", title: t("common.helpSection.investigate"), tours: pick(INVESTIGATE_TOURS) },
    { id: "automate", title: t("common.helpSection.automate"), tours: pick(AUTOMATE_TOURS) },
    { id: "connect", title: t("common.helpSection.connect"), tours: pick(CONNECT_TOURS) },
  ];
}

export const HelpSection: React.FC<HelpSectionProps> = ({ navigate, groups }) => {
  // Completion is read from the progress snapshot, so the rows update when a tour finishes or is reset, here or in
  // another tab.
  const progress = useSyncExternalStore(subscribeToTourProgress, getTourProgressSnapshot, () => "");
  const completedIds = completedTourIds(progress);
  const { t } = useTranslation();
  const visibleGroups = (groups ?? desktopTourGroups(t)).filter((group) => group.tours.length > 0);

  return (
    <div className="space-y-4">
      {visibleGroups.map((group) => {
        const headingId = `help-tours-${group.id}`;
        return (
          <section key={group.id} aria-labelledby={headingId}>
            <h3 id={headingId} className="mb-1.5 text-xs font-medium text-muted-foreground">
              {group.title}
            </h3>
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border/60 bg-card shadow-sm">
              {group.tours.map((tour) => (
                <TourRow
                  key={tour.id}
                  tour={tour}
                  completed={completedIds.has(tour.id)}
                  navigate={navigate}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
};
