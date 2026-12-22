import { useState, type ReactNode } from "react";

import { ArrowDown, Plus } from "../../icons";
import { cn } from "../../lib/utils";
import type { RunbookActionRecord } from "../../services";
import { useRunbookPermissions } from "../../services/context";
import { RUNBOOK_ADD_ACTION_BUTTON_CLASS } from "./runbookButtonStyles";
import type { TranslationFn } from "./types";

export type SortableItemOptions = {
  id: string;
  index: number;
  disabled: boolean;
  group: string;
  type: string;
  accept: string;
  /** The element that starts a drag, when that is not the whole card. */
  handle?: Element;
};

export type SortableItemState = {
  ref: (node: HTMLElement | null) => void;
  isDragging: boolean;
  isDragSource: boolean;
  isDropTarget: boolean;
};

export type SortableItemProps = SortableItemOptions & {
  children: (sortable: SortableItemState) => ReactNode;
};

// A component, not a hook: the drag-and-drop runtime is injected, and React
// Compiler only compiles hooks it can see statically. The host defines this
// component once at module level and calls the sortable hook inside it.
export type SortableItemComponent = (props: SortableItemProps) => ReactNode;

type SortableActionWrapperProps = {
  id: string;
  index: number;
  expanded: boolean;
  disabled: boolean;
  showConnector: boolean;
  SortableItem: SortableItemComponent;
  children: (api: {
    isDragging: boolean;
    isDragSource: boolean;
    isDropTarget: boolean;
  }) => ReactNode;
};

function SortableActionWrapper({
  id,
  index,
  expanded,
  disabled,
  showConnector,
  SortableItem,
  children,
}: SortableActionWrapperProps) {
  // dnd-kit labels the drag handle as a disabled button for screen readers. A step that cannot be dragged still holds
  // working fields, so a detached element takes those labels instead of the step.
  const [detachedHandle] = useState(() => document.createElement("span"));
  return (
    <SortableItem
      id={id}
      index={index}
      disabled={disabled}
      group="runbook-actions"
      type="runbook-action"
      accept="runbook-action"
      handle={disabled ? detachedHandle : undefined}
    >
      {({ ref, isDragging, isDragSource, isDropTarget }) => {
        const showDropGap = isDropTarget && !isDragSource;

        // The connector arrow lives inside the sortable element so it moves
        // with its card while dnd-kit reorders the DOM; a sibling connector
        // would be left behind mid-drag and cards would pile up between stale
        // arrows.
        return (
          <div
            // A new element: dnd-kit never takes the drag labels off the old one.
            key={String(expanded)}
            ref={ref}
            data-runbook-action-id={id}
            className={cn(
              "transition-[padding,margin] duration-150 ease-out",
              showDropGap && "py-5",
            )}
          >
            {children({ isDragging, isDragSource, isDropTarget })}
            {showConnector && (
              <div
                aria-hidden="true"
                className={cn(
                  "pointer-events-none flex h-7 items-center justify-center text-muted-foreground/50",
                  (isDragSource || isDragging) && "opacity-0",
                )}
              >
                <ArrowDown size={15} strokeWidth={1.8} />
              </div>
            )}
          </div>
        );
      }}
    </SortableItem>
  );
}

type RunbookActionListProps = {
  actions: RunbookActionRecord[];
  SortableItem: SortableItemComponent;
  isExpanded: (action: RunbookActionRecord) => boolean;
  renderExpandedCard: (
    action: RunbookActionRecord,
    index: number,
  ) => ReactNode;
  renderCollapsedCard: (
    action: RunbookActionRecord,
    index: number,
    api: {
      isDragging: boolean;
      isDragSource: boolean;
      isDropTarget: boolean;
    },
  ) => ReactNode;
  onAddActionAt: (index: number) => void;
  className?: string;
  t: TranslationFn;
};

export function RunbookActionList({
  actions,
  SortableItem,
  isExpanded,
  renderExpandedCard,
  renderCollapsedCard,
  onAddActionAt,
  className,
  t,
}: RunbookActionListProps) {
  // Without write permission the steps can be read but not added or reordered.
  const { canWrite } = useRunbookPermissions();

  return (
    <div
      data-tour="runbooks-actions-list"
      className={cn("max-w-2xl", className)}
    >
      {actions.map((action, index) => {
        const expanded = isExpanded(action);
        const showConnector = !expanded && index < actions.length - 1;

        return (
          <SortableActionWrapper
            key={action.id}
            id={action.id}
            index={index}
            expanded={expanded}
            disabled={expanded || !canWrite}
            showConnector={showConnector}
            SortableItem={SortableItem}
          >
            {(sortableApi) => (
              <>
                {expanded && renderExpandedCard(action, index)}
                {!expanded && renderCollapsedCard(action, index, sortableApi)}
                {expanded && canWrite && (
                  <div className="flex py-3">
                    <button
                      type="button"
                      data-tour="runbooks-add-action"
                      onClick={() => {
                        onAddActionAt(index + 1);
                      }}
                      disabled={action.title.trim().length === 0}
                      className={RUNBOOK_ADD_ACTION_BUTTON_CLASS}
                    >
                      <Plus size={14} aria-hidden="true" />
                      {t("runbooks.runbook.addActionHere")}
                    </button>
                  </div>
                )}
              </>
            )}
          </SortableActionWrapper>
        );
      })}
      {canWrite && actions.length > 0 && !actions.some(isExpanded) && (
        <div className="mt-3 flex">
          <button
            type="button"
            onClick={() => {
              onAddActionAt(actions.length);
            }}
            className={RUNBOOK_ADD_ACTION_BUTTON_CLASS}
          >
            <Plus size={14} aria-hidden="true" />
            {t("runbooks.runbook.addAction")}
          </button>
        </div>
      )}
    </div>
  );
}
