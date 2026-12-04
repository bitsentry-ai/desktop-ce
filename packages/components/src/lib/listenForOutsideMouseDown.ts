export function listenForOutsideMouseDown(element: HTMLElement, onOutside: () => void): () => void {
  const owner = element.ownerDocument;
  const handle = (event: MouseEvent) => {
    if (event.target instanceof Node && !element.contains(event.target)) onOutside();
  };
  owner.addEventListener("mousedown", handle);
  return () => { owner.removeEventListener("mousedown", handle); };
}
