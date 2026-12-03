import { CommandPalette, type CommandPaletteGroup } from "./CommandPalette";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsList";
import type { ShortcutCommand } from "./registry";
import { requireGlobalShortcuts } from "./useGlobalShortcuts";

export interface CommandPaletteHostProps {
  commands: readonly ShortcutCommand[];
  groups?: readonly CommandPaletteGroup[];
  placeholder?: string;
}

/**
 * Mount once inside `CommandPaletteProvider`: renders the palette and the `?`
 * shortcuts dialog.
 */
export function CommandPaletteHost({ commands, groups, placeholder }: CommandPaletteHostProps) {
  requireGlobalShortcuts();
  return (
    <>
      <CommandPalette commands={commands} groups={groups} placeholder={placeholder} />
      <KeyboardShortcutsDialog commands={commands} />
    </>
  );
}
