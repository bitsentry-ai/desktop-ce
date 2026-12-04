import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";

export interface CommandPaletteState {
  /** False outside a `CommandPaletteProvider`, so a button using it can hide itself. */
  available: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  openPalette: () => void;
  closePalette: () => void;
  togglePalette: () => void;
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
  openShortcuts: () => void;
}

const noop = () => {};

const UNAVAILABLE: CommandPaletteState = {
  available: false,
  open: false,
  setOpen: noop,
  openPalette: noop,
  closePalette: noop,
  togglePalette: noop,
  shortcutsOpen: false,
  setShortcutsOpen: noop,
  openShortcuts: noop,
};

const CommandPaletteContext = createContext<CommandPaletteState>(UNAVAILABLE);

/** The palette and shortcuts dialog share one open state with the window keyboard handler. */
export function createCommandPalette() {
  const listeners = new Set<() => void>();
  const setDialogs = (open: boolean, shortcutsOpen: boolean) => {
    if (state.open === open && state.shortcutsOpen === shortcutsOpen) return;
    state = { ...state, open, shortcutsOpen };
    listeners.forEach((notify) => notify());
  };
  let state: CommandPaletteState = {
    available: true, open: false, shortcutsOpen: false,
    setOpen: (open) => { setDialogs(open, !open && state.shortcutsOpen); },
    openPalette: () => { setDialogs(true, false); },
    closePalette: () => { setDialogs(false, state.shortcutsOpen); },
    togglePalette: () => { setDialogs(!state.open, false); },
    setShortcutsOpen: (open) => { setDialogs(!open && state.open, open); },
    openShortcuts: () => { setDialogs(false, true); },
  };
  return {
    getSnapshot: () => state,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}

const defaultPalette = createCommandPalette();

export function CommandPaletteProvider({ palette = defaultPalette, children }: { palette?: ReturnType<typeof createCommandPalette>; children: ReactNode }) {
  const value = useSyncExternalStore(palette.subscribe, palette.getSnapshot, palette.getSnapshot);
  return <CommandPaletteContext.Provider value={value}>{children}</CommandPaletteContext.Provider>;
}

/** Opens and closes the command palette, for a "Search ⌘K" button. Inert outside a provider. */
export function useCommandPalette(): CommandPaletteState {
  return useContext(CommandPaletteContext);
}
