import { Fragment, useRef, useState, type ReactNode } from "react";

import { Plus } from "../../icons";
import { cn } from "../../lib/utils";
import type { ConnectorDescriptor, RunbookActionRecord, RunbookActionType } from "../../services";
import { useRunbookPermissions } from "../../services/context";
import { RUNBOOK_ADD_ACTION_BUTTON_CLASS } from "./runbookButtonStyles";
import { NewStepCard, type StepTypeOption } from "./RunbookStepTypePicker";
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
  /** What an empty runbook shows, with the function that starts its first step. */
  renderEmpty: (onAdd: () => void) => ReactNode;
  typeOptions: readonly StepTypeOption[];
  connectors: readonly ConnectorDescriptor[];
  /** Closes the open step so that a new one can start; false when it has unsaved changes and stays open. */
  onRequestAdd: () => boolean;
  onAddActionAt: (index: number, type: RunbookActionType) => void;
  className?: string;
  t: TranslationFn;
};

export function RunbookActionList({
  actions,
  SortableItem,
  isExpanded,
  renderExpandedCard,
  renderCollapsedCard,
  renderEmpty,
  typeOptions,
  connectors,
  onRequestAdd,
  onAddActionAt,
  className,
  t,
}: RunbookActionListProps) {
  // Without write permission the steps can be read but not added or reordered.
  const { canWrite } = useRunbookPermissions();
  // dnd-kit labels the drag handle as a disabled button for screen readers. A step that cannot be dragged still holds
  // working fields, so a detached element takes those labels instead of the step.
  const [detachedHandle] = useState(() => document.createElement("span"));

  const listRef = useRef<HTMLDivElement>(null);
  // The picker remembers the step it sits before (null: the end), so it keeps its place when a step above it goes.
  const [newStepBefore, setNewStepBefore] = useState<string | null>();
  const hasOpenStep = actions.some(isExpanded);
  if (newStepBefore !== undefined && hasOpenStep) setNewStepBefore(undefined);
  const beforeIndex = actions.findIndex(({ id }) => id === newStepBefore);
  let newStepAt: number | null = null;
  if (newStepBefore !== undefined) newStepAt = beforeIndex === -1 ? actions.length : beforeIndex;

  const startStepAt = (index: number) => {
    if (onRequestAdd()) setNewStepBefore(actions.find((_, position) => position === index)?.id ?? null);
  };
  const newStepCard = newStepAt !== null && (
    <NewStepCard
      index={newStepAt}
      options={typeOptions}
      connectors={connectors}
      onChoose={(type) => {
        setNewStepBefore(undefined);
        onAddActionAt(newStepAt, type);
      }}
      onCancel={() => {
        setNewStepBefore(undefined);
        listRef.current?.focus({ preventScroll: true });
      }}
      t={t}
    />
  );

  return (
    <div
      ref={listRef}
      tabIndex={-1}
      data-tour="runbooks-actions-list"
      className={cn("max-w-2xl outline-none", className)}
    >
      {actions.length === 0 && newStepAt === null && renderEmpty(() => { startStepAt(0); })}
      {actions.map((action, index) => {
        const expanded = isExpanded(action);
        const disabled = expanded || !canWrite;

        return (
          <Fragment key={action.id}>
            {newStepAt === index && newStepCard}
            <SortableItem
              id={action.id}
              index={index}
              disabled={disabled}
              group="runbook-actions"
              type="runbook-action"
              accept="runbook-action"
              handle={disabled ? detachedHandle : undefined}
            >
              {({ ref, isDragging, isDragSource, isDropTarget }) => (
                <div
                  // A new element: dnd-kit never takes the drag labels off the old one.
                  key={String(expanded)}
                  ref={ref}
                  data-runbook-action-id={action.id}
                  className={cn(
                    "transition-[padding,margin] duration-150 ease-out",
                    (index < actions.length - 1 || newStepAt !== null) && !(expanded && canWrite) && "pb-2",
                    isDropTarget && !isDragSource && "py-5",
                  )}
                >
                  {expanded && renderExpandedCard(action, index)}
                  {!expanded && renderCollapsedCard(action, index, { isDragging, isDragSource, isDropTarget })}
                  {expanded && canWrite && (
                    <div className="flex py-3">
                      <button
                        type="button"
                        data-tour="runbooks-add-action"
                        // A press outside the step closes it, and the button would move away before the click.
                        onMouseDown={(event) => { event.stopPropagation(); }}
                        onClick={() => {
                          startStepAt(index + 1);
                        }}
                        disabled={action.title.trim().length === 0}
                        className={RUNBOOK_ADD_ACTION_BUTTON_CLASS}
                      >
                        <Plus size={14} aria-hidden="true" />
                        {t("runbooks.runbook.addActionHere")}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </SortableItem>
          </Fragment>
        );
      })}
      {newStepAt !== null && newStepAt >= actions.length && newStepCard}
      {canWrite && actions.length > 0 && !hasOpenStep && newStepAt === null && (
        <div className="mt-3 flex">
          <button
            type="button"
            onClick={() => {
              startStepAt(actions.length);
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
