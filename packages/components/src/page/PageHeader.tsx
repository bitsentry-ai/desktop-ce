import type { ReactNode, Ref } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import { cn } from "../lib/utils";
import { PAGE_TITLE_CLASS, pageColumnClass } from "./page-classes";

type PageWidth = Parameters<typeof pageColumnClass>[0];

/**
 * A page whose title scrolls away with its content: the column, with room above the title and below the last row.
 * `scrollRef` reaches the scrolling element, for a page that restores its scroll position.
 */
export function PageBody({
  children,
  width,
  className,
  scrollRef,
}: {
  children: ReactNode;
  width?: PageWidth;
  className?: string;
  scrollRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
      <div
        className={cn(pageColumnClass(width), "pb-16 pt-8 sm:pt-10", className)}
      >
        {children}
      </div>
    </div>
  );
}

/** The title band of a page whose content scrolls by itself under it, such as a chat or a two-pane result. */
export function PageHeaderBand({
  children,
  width,
}: {
  children: ReactNode;
  width?: PageWidth;
}) {
  return (
    <div className="bs-page-header shrink-0 border-b border-border">
      <div className={cn(pageColumnClass(width), "pb-4 pt-5")}>{children}</div>
    </div>
  );
}

/** The small link above a detail page's title that goes back to the list it came from. */
export function PageBackLink({ to, label }: { to: string; label: string }) {
  return (
    <Link
      to={to}
      className="-ml-1 mb-1 inline-flex items-center gap-0.5 rounded-sm pr-1 text-[13px] leading-5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <ChevronLeft size={14} aria-hidden="true" />
      {label}
    </Link>
  );
}

/**
 * The title row of every Dashboard page: an optional link back to the list, the title, an optional count beside it
 * (a string for a count that is a floor, such as "100+") and the page's actions on the right. On a phone the
 * title keeps the row: the `status` wraps under it with the actions beside it on the right, and the actions take a row of their own only when the two do not fit together. Anything passed as children (tabs, a search field) sits under the title.
 * `title` takes a string for a plain heading, or an element styled with `PAGE_TITLE_CLASS` for a title that can be edited.
 */
export function PageHeader({
  title,
  back,
  status,
  actions,
  children,
  className,
}: {
  title: ReactNode;
  back?: { to: string; label: string };
  status?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const hasStatus = status !== undefined && status !== null && status !== false;
  return (
    <header className={cn("flex flex-col gap-5", className)}>
      <div>
        {back !== undefined && <PageBackLink to={back.to} label={back.label} />}
        <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2">
          <div
            className={cn(
              "flex min-w-0 max-w-full flex-auto flex-wrap items-center gap-x-2.5 gap-y-1.5 sm:flex-1 sm:flex-nowrap",
              hasStatus && "max-sm:contents",
            )}
          >
            <div className="flex min-w-0 items-center gap-2.5 max-sm:basis-full">
              {typeof title === "string" && (
                <h1 className={cn(PAGE_TITLE_CLASS, "truncate")}>{title}</h1>
              )}
              {typeof title !== "string" && title}
            </div>
            {hasStatus && (
              <div className="contents max-sm:flex max-sm:min-w-0 max-sm:flex-auto max-sm:items-center">
                {status}
              </div>
            )}
          </div>
          {actions !== undefined && (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {actions}
            </div>
          )}
        </div>
      </div>
      {children}
    </header>
  );
}
