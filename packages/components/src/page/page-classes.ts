/** The one heading style every Dashboard page uses for its title. */
export const PAGE_TITLE_CLASS =
  "text-2xl font-semibold leading-8 tracking-[-0.02em] text-foreground";

type PageWidth = "column" | "wide" | "chat";

const PAGE_WIDTH_CLASS: Record<PageWidth, string> = {
  column: "mx-auto w-full max-w-[834px] px-4 sm:px-8",
  wide: "w-full px-4 sm:px-8",
  chat: "mx-auto w-full max-w-[864px] px-4 sm:px-8",
};

/**
 * The centred column every page lines its title and its content up in. `wide` is for pages that need the full
 * width, and `chat` is the narrower column of an incident conversation.
 */
export function pageColumnClass(width: PageWidth = "column") {
  return PAGE_WIDTH_CLASS[width];
}

const ROW_SHAPE_CLASS =
  "group -mx-3 flex items-center gap-3 rounded-xl px-3 py-2";

export const LIST_ROW_CLASS =
  `${ROW_SHAPE_CLASS} transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 has-[:focus-visible]:bg-muted/60 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/60`;

export const STATIC_ROW_CLASS = ROW_SHAPE_CLASS;

/** The soft framed panel an empty list sits in, so an empty page still has a shape. */
export const EMPTY_PANEL_CLASS =
  "rounded-2xl border border-border/60 bg-muted/30 py-14";

/** The small muted heading over a group of list rows. */
export const LIST_GROUP_HEADING_CLASS =
  "pb-1.5 text-xs font-medium text-muted-foreground";
