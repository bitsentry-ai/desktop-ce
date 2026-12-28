import { markHiddenCharacters } from "../lib/mark-hidden-characters";
import { cn } from "../lib/utils";
import { readableKey } from "./recordTable";

const LONG_TEXT_LINES = 12;
const LONG_TEXT_LENGTH = 1000;

const CODE_FIELDS = new Set(["command", "url", "headers", "body", "query", "pluginInput"]);

/** Whether the text, or the field that holds it, reads best in a fixed-width font. */
export function isCodeText(text: string, name: string): boolean {
  return CODE_FIELDS.has(name.split(".")[0]) || (!text.includes(" ") && /[/:._-]/.test(text));
}

/** Text as stored, with its spaces and line breaks; only a very long one scrolls. `name` is the field that holds it. */
export function ExactText({ text, name }: { text: string; name: string }) {
  const long = text.length > LONG_TEXT_LENGTH || text.split("\n").length > LONG_TEXT_LINES;
  return (
    <span
      {...(long && { role: "group", "aria-label": readableKey(markHiddenCharacters(name)), tabIndex: 0 })}
      className={cn(
        "block whitespace-pre-wrap [overflow-wrap:anywhere]",
        isCodeText(text, name) && "font-mono text-[12px]",
        long && "max-h-64 overflow-y-auto rounded-sm [scrollbar-width:thin] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )}
    >
      {markHiddenCharacters(text)}
    </span>
  );
}
