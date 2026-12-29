import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { cn } from "../lib/utils";

const CODE_FIELDS = new Set(["command", "url", "headers", "body", "query", "connectorInput"]);

/** Whether the text, or the field that holds it, reads best in a fixed-width font. */
export function isCodeText(text: string, name: string): boolean {
  return CODE_FIELDS.has(name) || (!text.includes(" ") && /[/:._-]/.test(text));
}

/** Text as stored, with its spaces and line breaks, never cut or scrolled. `name` is the field that holds it. */
export function ExactText({ text, name }: { text: string; name: string }) {
  return (
    <span className={cn("block whitespace-pre-wrap [overflow-wrap:anywhere]", isCodeText(text, name) && "font-mono text-[12px]")}>
      {markHiddenCharacters(text)}
    </span>
  );
}
