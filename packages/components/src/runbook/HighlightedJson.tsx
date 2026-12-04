import { useMemo } from "react";

import { jsonTokenKindSchema, tokenizeJson, type JsonTokenKind } from "./jsonTokens";

// Restrained on purpose: keys read as plain text, values pick up the theme's
// status text colours, structure recedes.
const TOKEN_CLASS: Record<JsonTokenKind, string | undefined> = {
  [jsonTokenKindSchema.enum.key]: "text-foreground",
  [jsonTokenKindSchema.enum.string]: "text-[hsl(var(--success-text))]",
  [jsonTokenKindSchema.enum.number]: "text-[hsl(var(--info-text))]",
  [jsonTokenKindSchema.enum.literal]: "text-[hsl(var(--warning-text))]",
  [jsonTokenKindSchema.enum.punctuation]: "text-muted-foreground",
  [jsonTokenKindSchema.enum.text]: undefined,
};

/** Syntax-coloured JSON text, meant to sit inside a `<pre>`. */
export function HighlightedJson({ text }: { text: string }) {
  const tokens = useMemo(() => tokenizeJson(text), [text]);
  return (
    <>
      {tokens.map((token) => (
        <span key={token.start} className={TOKEN_CLASS[token.kind]}>
          {token.text}
        </span>
      ))}
    </>
  );
}
