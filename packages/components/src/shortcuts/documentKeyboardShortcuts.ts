type DocumentKeyboardShortcut = (event: KeyboardEvent) => void;

const shortcuts = new WeakMap<Document, Set<DocumentKeyboardShortcut>>();
const installed = new WeakSet<Document>();

export function installDocumentKeyboardShortcuts(owner: Document): () => void {
  if (installed.has(owner)) return () => undefined;
  const handlers = shortcuts.get(owner) ?? new Set<DocumentKeyboardShortcut>();
  shortcuts.set(owner, handlers);
  const dispatch = (event: KeyboardEvent) => {
    for (const handler of [...handlers]) handler(event);
  };
  owner.addEventListener("keydown", dispatch);
  installed.add(owner);
  return () => {
    owner.removeEventListener("keydown", dispatch);
    installed.delete(owner);
  };
}

export function registerDocumentKeyboardShortcut(element: HTMLElement, handler: DocumentKeyboardShortcut): () => void {
  const owner = element.ownerDocument;
  const handlers = shortcuts.get(owner) ?? new Set<DocumentKeyboardShortcut>();
  shortcuts.set(owner, handlers);
  handlers.add(handler);
  return () => { handlers.delete(handler); };
}
