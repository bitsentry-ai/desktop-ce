import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { RowGlyph } from "../page/ListParts";
import { STATIC_ROW_CLASS } from "../page/page-classes";

/** One kind of thing to connect, under a heading whose hint says how that kind runs. Help tours find it by `tourId`. */
export function CatalogSection({ icon: Icon, title, hint, tourId, children }: { icon: LucideIcon; title: string; hint: string; tourId?: string; children: ReactNode }) {
  return <section aria-label={title} data-tour={tourId} className="space-y-2">
    <h2 className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium leading-5 text-foreground">
      <Icon aria-hidden="true" className="size-4 shrink-0 self-center text-muted-foreground" />
      {title}
      <span className="text-xs font-normal text-muted-foreground">{hint}</span>
    </h2>
    {children}
  </section>;
}

/** The two-column grid the entries of a catalog section sit in. */
export function CatalogGrid({ children }: { children: ReactNode }) {
  return <ul className="grid grid-cols-1 gap-x-8 gap-y-0.5 sm:grid-cols-2">{children}</ul>;
}

/** One catalog entry: a tile, its name, up to two lines that say what it is for, and the buttons that set it up. Where the text would get too narrow, the buttons move under it. */
export function CatalogRow({ glyph, name, description, tourId, children }: { glyph: ReactNode; name: string; description: string; tourId?: string; children: ReactNode }) {
  return <li data-tour={tourId} className={`${STATIC_ROW_CLASS} flex-wrap`}>
    <RowGlyph className="text-xs font-semibold">{glyph}</RowGlyph>
    <div className="min-w-40 flex-1">
      <p className="truncate text-sm font-medium leading-5 text-foreground">{name}</p>
      {description !== "" && <p className="line-clamp-2 text-[13px] leading-5 text-muted-foreground" title={description}>{description}</p>}
    </div>
    <div className="flex max-w-full flex-wrap items-center gap-1.5">{children}</div>
  </li>;
}
