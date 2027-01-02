import { useId, useRef, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "../lib/utils";

/** One entry in the list column of {@link SettingsMasterDetail}. */
export interface SettingsMasterDetailItem {
  id: string;
  title: ReactNode;
  /** One short line under the title that says the state in words. */
  meta?: ReactNode;
  logo?: ReactNode;
  /** A small badge after the title, such as "Default". */
  badge?: ReactNode;
  /** Muted title and logo, for an entry that is off or not installed. */
  muted?: boolean;
  /** Extra small text on the right, such as "Unsaved". */
  trailing?: ReactNode;
}

/** A run of list entries with an optional heading such as "Connected". */
export interface SettingsMasterDetailGroup {
  id: string;
  heading?: ReactNode;
  items: SettingsMasterDetailItem[];
}

export interface SettingsMasterDetailProps {
  /** Accessible name of the list. */
  listLabel: string;
  groups: SettingsMasterDetailGroup[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** The detail pane of the selected entry. */
  children: ReactNode;
}

const settingsMasterDetailFrameClass =
  "grid grid-cols-1 overflow-hidden rounded-xl border border-border bg-card md:grid-cols-[220px_minmax(0,1fr)]";

function flattenIds(groups: SettingsMasterDetailGroup[]): string[] {
  return groups.flatMap((group) => group.items.map((item) => item.id));
}

/** Picks the id to show first: the preferred one when it is listed, else the first entry. */
export function resolveSettingsSelection(
  groups: SettingsMasterDetailGroup[],
  selectedId: string | null,
  preferredId: string | null,
): string | null {
  const ids = flattenIds(groups);
  if (selectedId !== null && ids.includes(selectedId)) return selectedId;
  if (preferredId !== null && ids.includes(preferredId)) return preferredId;
  return ids[0] ?? null;
}

function nextIdForKey(ids: string[], currentId: string | null, key: string): string | null {
  const index = currentId === null ? -1 : ids.indexOf(currentId);
  if (key === "ArrowDown") return ids[Math.min(ids.length - 1, index + 1)] ?? null;
  if (key === "ArrowUp") return ids[Math.max(0, index - 1)] ?? null;
  if (key === "Home") return ids[0] ?? null;
  if (key === "End") return ids[ids.length - 1] ?? null;
  return null;
}

function SettingsMasterDetailRow({
  item,
  selected,
  tabStop,
  onSelect,
}: {
  item: SettingsMasterDetailItem;
  selected: boolean;
  tabStop: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      data-settings-item-id={item.id}
      aria-current={selected ? "true" : undefined}
      tabIndex={tabStop ? 0 : -1}
      onClick={() => {
        onSelect(item.id);
      }}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-lg p-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected ? "bg-[hsl(var(--selection))]" : "hover:bg-muted",
      )}
    >
      {item.logo !== undefined && <SettingsLogoTile muted={item.muted}>{item.logo}</SettingsLogoTile>}
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "truncate text-[13px] font-medium leading-[18px]",
              item.muted === true ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {item.title}
          </span>
          {item.badge}
        </span>
        {item.meta !== undefined && (
          <span className="block truncate text-[11.5px] leading-4 text-muted-foreground">{item.meta}</span>
        )}
      </span>
      {item.trailing !== undefined && (
        <span className="shrink-0 text-[11px] text-muted-foreground">{item.trailing}</span>
      )}
    </button>
  );
}

/**
 * Settings list plus detail: a tinted list of entries on the left and the selected entry's detail on the right.
 * Below `md` the list stacks above the detail. Up, Down, Home and End move the selection.
 */
export function SettingsMasterDetail({
  listLabel,
  groups,
  selectedId,
  onSelect,
  children,
}: SettingsMasterDetailProps) {
  const listRef = useRef<HTMLElement | null>(null);
  const headingIdPrefix = useId();
  const ids = flattenIds(groups);
  const tabStopId = resolveSettingsSelection(groups, selectedId, null);

  function handleKeyDown(event: KeyboardEvent<HTMLElement>): void {
    const nextId = nextIdForKey(ids, tabStopId, event.key);
    if (nextId === null) return;
    event.preventDefault();
    onSelect(nextId);
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>("[data-settings-item-id]") ?? [];
    for (const button of buttons) {
      if (button.dataset.settingsItemId === nextId) button.focus();
    }
  }

  return (
    <div className={settingsMasterDetailFrameClass} data-testid="settings-master-detail">
      <nav
        ref={listRef}
        aria-label={listLabel}
        onKeyDown={handleKeyDown}
        className="flex flex-col gap-0.5 border-b border-border bg-[hsl(var(--card-secondary))] p-1.5 md:border-b-0 md:border-r"
      >
        {groups.map((group) => {
          const headingId = `${headingIdPrefix}-${group.id}`;
          const hasHeading = group.heading !== undefined;
          return (
            <div
              key={group.id}
              role={hasHeading ? "group" : undefined}
              aria-labelledby={hasHeading ? headingId : undefined}
              className="flex flex-col gap-0.5"
            >
              {hasHeading && (
                <p id={headingId} className="px-2 pb-1 pt-2 text-[11px] font-medium text-muted-foreground">
                  {group.heading}
                </p>
              )}
              {group.items.map((item) => (
                <SettingsMasterDetailRow
                  key={item.id}
                  item={item}
                  selected={item.id === selectedId}
                  tabStop={item.id === tabStopId}
                  onSelect={onSelect}
                />
              ))}
            </div>
          );
        })}
      </nav>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** The 28px rounded tile that holds a provider logo. */
function SettingsLogoTile({ children, muted }: { children: ReactNode; muted?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-foreground",
        muted === true && "opacity-50",
      )}
    >
      {children}
    </span>
  );
}

/** Header of the detail pane: logo, name, one sub-line and trailing controls. */
export function SettingsDetailHeader({
  logo,
  title,
  subtitle,
  subtitleClassName,
  actions,
  children,
}: {
  logo?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  subtitleClassName?: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="border-b border-border">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3.5">
        {logo !== undefined && <SettingsLogoTile>{logo}</SettingsLogoTile>}
        <div className="min-w-[7.5rem] flex-1">
          <h3 className="truncate text-sm font-semibold text-foreground">{title}</h3>
          {subtitle !== undefined && (
            <p className={cn("truncate text-xs text-muted-foreground", subtitleClassName)}>{subtitle}</p>
          )}
        </div>
        {actions !== undefined && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

/** A titled run of rows inside the detail pane. */
export function SettingsDetailGroup({ title, tourId, children }: { title: ReactNode; tourId?: string; children: ReactNode }) {
  return (
    <section data-tour={tourId} className="mt-2">
      <h4 className="px-4 pb-1 pt-1.5 text-[11px] font-medium text-muted-foreground">{title}</h4>
      <div className="divide-y divide-border">{children}</div>
    </section>
  );
}

/** One row in a detail group: title and description on the left, control on the right. Controls wrap under the text on narrow widths. */
export function SettingsDetailRow({
  title,
  description,
  htmlFor,
  children,
  controlClassName,
  footer,
}: {
  title?: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  children?: ReactNode;
  /** Width of the control column, for example `sm:w-1/2` for a field. */
  controlClassName?: string;
  /** Content under the row, such as a sign-in panel. */
  footer?: ReactNode;
}) {
  let titleNode: ReactNode = null;
  if (title !== undefined && htmlFor !== undefined) {
    titleNode = (
      <label htmlFor={htmlFor} className="block text-[13px] font-medium text-foreground">
        {title}
      </label>
    );
  } else if (title !== undefined) {
    titleNode = <p className="text-[13px] font-medium text-foreground">{title}</p>;
  }
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-[11px]">
        <div className="min-w-[12rem] flex-1">
          {titleNode}
          {description !== undefined && (
            <div className="text-xs leading-[17px] text-muted-foreground">
              {description}
            </div>
          )}
        </div>
        {children !== undefined && (
          <div className={cn("flex min-w-0 flex-wrap items-center gap-1.5", controlClassName)}>{children}</div>
        )}
      </div>
      {footer}
    </div>
  );
}

/** A small on and off switch with an accessible name. */
export function SettingsSwitch({
  checked,
  onCheckedChange,
  label,
  disabled,
  id,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => {
        onCheckedChange(!checked);
      }}
      className={cn(
        "relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "bg-primary" : "bg-input",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "block size-3.5 rounded-full bg-background shadow-sm transition-transform",
          checked ? "translate-x-4" : "translate-x-0.5",
        )}
      />
    </button>
  );
}
