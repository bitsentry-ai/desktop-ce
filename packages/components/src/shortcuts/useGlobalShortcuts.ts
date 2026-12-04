import {
  createShortcutMatcher,
  hasOpenDialogOutsidePalette,
  isEditableTarget,
  type ShortcutContext,
} from "./keys";
import type { ShortcutCommand } from "./registry";

/** Reads focus and open dialogs at the moment of the keydown. */
export function readShortcutContext(event: Pick<KeyboardEvent, "target">): ShortcutContext {
  const doc = typeof document === "undefined" ? null : document;
  return {
    editableFocus: isEditableTarget(event.target) || isEditableTarget(doc?.activeElement ?? null),
    otherDialogOpen: hasOpenDialogOutsidePalette(doc),
  };
}

/**
 * Runs `commands` from one window keydown listener. Plain keys and `g` sequences do not fire while typing in a
 * field or while another dialog is open; chords with ⌘/Ctrl still fire in fields. Dispose the listener when its host closes.
 */
export function installGlobalShortcuts(readCommands: () => readonly ShortcutCommand[]) {
  const matcher = createShortcutMatcher();
  const listener = (event: KeyboardEvent) => {
    const match = matcher.handle(event, readCommands(), readShortcutContext(event));
    if (match?.kind !== "run") return;
    event.preventDefault();
    match.command.run();
  };
  window.addEventListener("keydown", listener);
  return () => {
    window.removeEventListener("keydown", listener);
    matcher.reset();
  };
}
