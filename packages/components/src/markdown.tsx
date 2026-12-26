import { useCopyFeedback } from "./hooks/useCopyFeedback";
import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  useContext,
  useCallback,
  memo,
  useState,
  type ReactNode,
} from "react";
import { CheckIcon, CopyIcon, Maximize2 } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "./lib/utils";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { useTranslation } from "@bitsentry-ce/i18n";
import { readCollapsible, readHiddenColumns, readRowCount, rehypeCompactTables, rehypeMarkHiddenCharacters } from "./markdownTableCompaction";
import { SHOW_FOLDED_ROWS_EVENT } from "./chat/citationDom";

const HTML_BREAK_TAG_REGEX = /<br\s*\/?>/gi;

export interface MarkdownContentProps {
  content: string;
  className?: string;
  paragraphizeSoftBreaks?: boolean;
  collapsedJsonLabel?: string;
  /**
   * Renders a fenced JSON block in place of the collapsed "View JSON" disclosure, for example as a table of records or
   * a short field summary. Gets the JSON text, the plain code block and the disclosure label.
   */
  renderJsonBlock?: JsonBlockRenderer;
  /** The text is still streaming: completed blocks are parsed once and only the live tail re-parses. */
  streaming?: boolean;
  /** Marks hidden and direction-changing characters, for text that a runbook step or a plugin returned. */
  markHidden?: boolean;
}

function readBacktickDelimiter(line: string, index: number): string | undefined {
  if (line[index] !== "`") return undefined;
  let end = index + 1;
  while (line[end] === "`") end += 1;
  return line.slice(index, end);
}

function getLastBacktickDelimiterIndexes(line: string): Map<number, number> {
  const lastIndexes = new Map<number, number>();
  for (let index = 0; index < line.length; ) {
    const delimiter = readBacktickDelimiter(line, index);
    if (delimiter === undefined) {
      index += 1;
      continue;
    }
    lastIndexes.set(delimiter.length, index);
    index += delimiter.length;
  }
  return lastIndexes;
}

function toggleCodeDelimiter(current: number, next: number): number {
  if (current === 0) return next;
  return current === next ? 0 : current;
}

interface MarkdownFence {
  marker: string;
  length: number;
  closingIndent: number;
  blockquoteDepth: number;
  listContentIndent?: number;
}

interface MarkdownBlockquoteContent {
  text: string;
  depth: number;
}

function skipUpToThreeSpaces(line: string): number {
  let index = 0;
  while (index < 3 && line[index] === " ") index += 1;
  return index;
}

function readBlockquoteContent(line: string): MarkdownBlockquoteContent {
  let index = skipUpToThreeSpaces(line);
  let depth = 0;
  while (line[index] === ">") {
    depth += 1;
    index += 1;
    if (line[index] === " " || line[index] === "\t") index += 1;
  }
  return { text: line.slice(index), depth };
}

function getIndentColumns(line: string): number {
  let columns = 0;
  for (const element of line) {
    if (element === " ") {
      columns += 1;
    } else if (element === "\t") {
      columns += 4 - (columns % 4);
    } else {
      break;
    }
  }
  return columns;
}

function isIndentedCodeLine(line: string): boolean {
  const blockquoteStart = skipUpToThreeSpaces(line);
  const content = line[blockquoteStart] === ">" ? readBlockquoteContent(line).text : line;
  return content.trim().length > 0 && getIndentColumns(content) >= 4;
}

function readFenceAt(line: string, index: number): MarkdownFence | undefined {
  const marker = line[index];
  if (marker !== "`" && marker !== "~") return undefined;
  let end = index;
  while (line[end] === marker) end += 1;
  if (end - index < 3 || (marker === "`" && line.slice(end).includes("`"))) {
    return undefined;
  }
  return {
    marker,
    length: end - index,
    closingIndent: 3,
    blockquoteDepth: 0,
  };
}

function readListContentStart(line: string, index: number): number | undefined {
  if (["-", "+", "*"].includes(line[index] ?? "")) index += 1;
  else {
    const digitStart = index;
    while (index - digitStart < 9 && /\d/.test(line[index] ?? "")) index += 1;
    if (index === digitStart || (line[index] !== "." && line[index] !== ")")) {
      return undefined;
    }
    index += 1;
  }
  if (line[index] !== " " && line[index] !== "\t") return undefined;
  while (line[index] === " " || line[index] === "\t") index += 1;
  return index;
}

function readFenceOpening(line: string): MarkdownFence | undefined {
  const { text, depth } = readBlockquoteContent(line);
  const contentStart = skipUpToThreeSpaces(text);
  const directFence = readFenceAt(text, contentStart);
  if (directFence !== undefined) {
    return { ...directFence, closingIndent: 3, blockquoteDepth: depth };
  }
  const listContentStart = readListContentStart(text, contentStart);
  if (listContentStart === undefined) return undefined;
  const listFence = readFenceAt(text, listContentStart);
  if (listFence === undefined) {
      return undefined;
    }
    return {
            ...listFence,
            closingIndent: listContentStart + 3,
            blockquoteDepth: depth,
            listContentIndent: getIndentColumns(
              text.slice(0, listContentStart).replace(/[^\t ]/g, " "),
            ),
          };
}

function isFenceClosing(line: string, fence: MarkdownFence): boolean {
  const { text, depth } = readBlockquoteContent(line);
  if (depth !== fence.blockquoteDepth) return false;
  let markerStart = 0;
  while (text[markerStart] === " ") markerStart += 1;
  if (markerStart > fence.closingIndent) return false;
  const closingFence = readFenceAt(text, markerStart);
  if (
    closingFence === undefined ||
    closingFence.marker !== fence.marker ||
    closingFence.length < fence.length
  ) {
    return false;
  }
  return text
    .slice(markerStart + closingFence.length)
    .split("")
    .every((character) => character === " " || character === "\t");
}

function isMarkdownTableDelimiter(line: string): boolean {
  const content = readBlockquoteContent(line).text;
  if (getIndentColumns(content) >= 4) return false;
  const cells = splitMarkdownTableCells(content);
  return (
    cells.length >= 1 &&
    cells.every((cell) => /^:?-+:?$/.test(cell.trim()))
  );
}

function getProtectedMarkdownLines(lines: string[]): Set<number> {
  const protectedLines = new Set<number>();
  let fence: MarkdownFence | undefined;
  lines.forEach((line, index) => {
    if (fence !== undefined) {
      const { text, depth } = readBlockquoteContent(line);
      const containerText = depth === 0 ? line : text;
      if (
        depth === fence.blockquoteDepth &&
        fence.listContentIndent !== undefined &&
        containerText.trim().length > 0 &&
        getIndentColumns(containerText) < fence.listContentIndent
      ) {
        fence = undefined;
      }
      if (fence !== undefined && depth >= fence.blockquoteDepth) {
        protectedLines.add(index);
        if (isFenceClosing(line, fence)) fence = undefined;
        return;
      }
      fence = undefined;
    }

    const opening = readFenceOpening(line);
    if (opening !== undefined) {
      fence = opening;
      protectedLines.add(index);
    } else if (isIndentedCodeLine(line)) {
      protectedLines.add(index);
    }
  });
  return protectedLines;
}

function hasTableSeparator(line: string): boolean {
  line = readBlockquoteContent(line).text;
  for (let index = 0; index < line.length; ) {
    if (line[index] === "\\" && index + 1 < line.length) {
      index += 2;
      continue;
    }
    if (line[index] === "|") return true;
    index += 1;
  }
  return false;
}

function scanUnescapedPipeIndexes(line: string, stopAtFirst = false): number[] {
  const indexes: number[] = [];
  const lastDelimiterIndexes = getLastBacktickDelimiterIndexes(line);
  let codeDelimiterLength = 0;
  for (let index = 0; index < line.length; ) {
    if (codeDelimiterLength === 0 && line[index] === "\\" && index + 1 < line.length) {
      index += 2;
      continue;
    }
    const delimiter = readBacktickDelimiter(line, index);
    if (delimiter !== undefined) {
      if (codeDelimiterLength > 0 || hasMatchingCodeDelimiter(lastDelimiterIndexes, index, delimiter)) {
        codeDelimiterLength = toggleCodeDelimiter(codeDelimiterLength, delimiter.length);
      }
      index += delimiter.length;
      continue;
    }
    if (line[index] === "|" && codeDelimiterLength === 0) {
      indexes.push(index);
      if (stopAtFirst) return indexes;
    }
    index += 1;
  }
  return indexes;
}

function hasPipeOutsideCodeSpan(line: string): boolean {
  return scanUnescapedPipeIndexes(readBlockquoteContent(line).text, true).length > 0;
}

function splitMarkdownTableCells(line: string): string[] {
  const pipes = scanUnescapedPipeIndexes(line);
  const cells: string[] = [];
  let start = 0;
  for (const pipeIndex of pipes) {
    cells.push(line.slice(start, pipeIndex));
    start = pipeIndex + 1;
  }
  cells.push(line.slice(start));
  if (cells[0]?.trim() === "") cells.shift();
  if (cells[cells.length - 1]?.trim() === "") cells.pop();
  return cells;
}

interface MarkdownTableLineInfo {
  lines: Set<number>;
  codeOnlyHeaderLines: Set<number>;
}

function readMarkdownTableHeaderText(content: string): string {
  const listContentStart = readListContentStart(
    content,
    skipUpToThreeSpaces(content),
  );
  if (listContentStart === undefined) {
      return content;
    }
    return content.slice(listContentStart);
}

function getMarkdownTableLines(
  lines: string[],
  protectedLines: Set<number>,
): MarkdownTableLineInfo {
  const tableLines = new Set<number>();
  const codeOnlyHeaderLines = new Set<number>();
  let index = 1;
  while (index < lines.length) {
    if (
      protectedLines.has(index) ||
      protectedLines.has(index - 1) ||
      !hasTableSeparator(lines[index - 1]) ||
      !isMarkdownTableDelimiter(lines[index])
    ) {
      index += 1;
      continue;
    }

    const headerContent = readBlockquoteContent(lines[index - 1]);
    const delimiterContent = readBlockquoteContent(lines[index]);
    const headerText = readMarkdownTableHeaderText(headerContent.text);
    const headerCells = splitMarkdownTableCells(headerText.trim());
    const delimiterCells = splitMarkdownTableCells(delimiterContent.text.trim());
    if (
      headerContent.depth !== delimiterContent.depth ||
      headerCells.length !== delimiterCells.length
    ) {
      index += 1;
      continue;
    }

    tableLines.add(index - 1);
    tableLines.add(index);
    if (!hasPipeOutsideCodeSpan(headerText)) {
      codeOnlyHeaderLines.add(index - 1);
    }
    let row = index + 1;
    for (; row < lines.length; row += 1) {
      const rowContent = readBlockquoteContent(lines[row]);
      if (
        protectedLines.has(row) ||
        lines[row].trim() === "" ||
        rowContent.depth !== headerContent.depth ||
        (isMarkdownStructuralLine(lines[row]) &&
          !(
            headerContent.depth > 0 &&
            !isMarkdownStructuralLine(rowContent.text)
          )) ||
        !hasTableSeparator(lines[row])
      ) {
        break;
      }
      tableLines.add(row);
    }
    index = row;
  }
  return { lines: tableLines, codeOnlyHeaderLines };
}

interface MarkdownEscapeResult {
  replacement: string;
  nextIndex: number;
}

function consumeEscapedCharacter(
  line: string,
  index: number,
  codeDelimiterLength: number,
): MarkdownEscapeResult | undefined {
  if (line[index] !== "\\" || index + 1 >= line.length) return undefined;
  if (codeDelimiterLength > 0 && line[index + 1] === "|") {
    return { replacement: "\\|", nextIndex: index + 2 };
  }
  if (codeDelimiterLength === 0) {
      return { replacement: line.slice(index, index + 2), nextIndex: index + 2 };
    }
    return undefined;
}

interface MarkdownDelimiterResult extends MarkdownEscapeResult {
  codeDelimiterLength: number;
}

function consumeBacktickDelimiter(
  line: string,
  index: number,
  codeDelimiterLength: number,
  lastDelimiterIndexes: Map<number, number>,
): MarkdownDelimiterResult | undefined {
  const delimiter = readBacktickDelimiter(line, index);
  if (delimiter === undefined) return undefined;
  if (
    codeDelimiterLength === 0 &&
    !hasMatchingCodeDelimiter(lastDelimiterIndexes, index, delimiter)
  ) {
    return {
      replacement: delimiter,
      nextIndex: index + delimiter.length,
      codeDelimiterLength,
    };
  }
  return {
    replacement: delimiter,
    nextIndex: index + delimiter.length,
    codeDelimiterLength: toggleCodeDelimiter(
      codeDelimiterLength,
      delimiter.length,
    ),
  };
}

function escapeInlineCodePipesInTableRow(
  line: string,
  preserveCodePipes = false,
): string {
  let result = "";
  let codeDelimiterLength = 0;
  const lastDelimiterIndexes = getLastBacktickDelimiterIndexes(line);
  for (let index = 0; index < line.length; ) {
    const escaped = consumeEscapedCharacter(
      line,
      index,
      codeDelimiterLength,
    );
    if (escaped !== undefined) {
      result += escaped.replacement;
      index = escaped.nextIndex;
      continue;
    }

    const delimiter = consumeBacktickDelimiter(
      line,
      index,
      codeDelimiterLength,
      lastDelimiterIndexes,
    );
    if (delimiter !== undefined) {
      result += delimiter.replacement;
      codeDelimiterLength = delimiter.codeDelimiterLength;
      index = delimiter.nextIndex;
      continue;
    }

    const isCodePipe = line[index] === "|" && codeDelimiterLength > 0;
    result += isCodePipe && !preserveCodePipes ? "\\|" : line[index];
    index += 1;
  }
  return result;
}

function hasMatchingCodeDelimiter(
  lastDelimiterIndexes: Map<number, number>,
  openingIndex: number,
  openingDelimiter: string,
): boolean {
  return (lastDelimiterIndexes.get(openingDelimiter.length) ?? -1) > openingIndex;
}

function normalizeLineBreaks(content: string): string {
  let normalized = content;
  if (normalized.includes("\r")) normalized = normalized.replace(/\r\n/g, "\n");
  if (normalized.includes("<")) normalized = normalized.replace(HTML_BREAK_TAG_REGEX, "\n");
  return normalized;
}

// Only a pipe inside inline code of a table row needs a change, so text without this is returned as it is.
const CODE_BEFORE_PIPE = /`[^`\n]*\|/;

export function normalizeMarkdownContent(content: string): string {
  const withBreaks = normalizeLineBreaks(content);
  if (!CODE_BEFORE_PIPE.test(withBreaks)) return withBreaks;
  const lines = withBreaks.split("\n");
  const protectedLines = getProtectedMarkdownLines(lines);
  const tableInfo = getMarkdownTableLines(lines, protectedLines);
  if (tableInfo.lines.size === 0) return withBreaks;
  return lines
    .map((line, index) => {
      if (tableInfo.lines.has(index)) {
        return escapeInlineCodePipesInTableRow(
          line,
          tableInfo.codeOnlyHeaderLines.has(index),
        );
      }
      return line;
    })
    .join("\n");
}

const MARKDOWN_HEADING_LINE_REGEX = /^\s{0,3}#{1,6}\s/;
const MARKDOWN_QUOTE_LINE_REGEX = /^\s{0,3}>\s?/;
const MARKDOWN_BULLET_LINE_REGEX = /^\s*[-*+]\s+/;
const MARKDOWN_ORDERED_LIST_LINE_REGEX = /^\s*\d+[.)]\s+/;
const MARKDOWN_HTML_BLOCK_TAGS = new Set(
  "address article aside blockquote body caption center col colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu nav noframes ol p pre script search section style summary table tbody td tfoot th thead title tr track ul".split(" "),
);

function isMarkdownHtmlBlockLine(line: string): boolean {
  const match = /^\s{0,3}<\/?([a-z][a-z0-9-]*)(?:\s|\/?>)/i.exec(line);
  return match !== null && MARKDOWN_HTML_BLOCK_TAGS.has(match[1].toLowerCase());
}

function isMarkdownStructuralLine(line: string): boolean {
  return readFenceOpening(line) !== undefined ||
    MARKDOWN_HEADING_LINE_REGEX.test(line) ||
    MARKDOWN_QUOTE_LINE_REGEX.test(line) ||
    MARKDOWN_BULLET_LINE_REGEX.test(line) ||
    MARKDOWN_ORDERED_LIST_LINE_REGEX.test(line) ||
    isMarkdownHtmlBlockLine(line) ||
    isIndentedCodeLine(line);
}

export function paragraphizePlainTextSoftBreaks(content: string): string {
  const normalized = content
    .replace(/\r\n/g, "\n")
    .replace(HTML_BREAK_TAG_REGEX, "\n");
  const lines = normalized.split("\n");

  if (
    lines.some(isMarkdownStructuralLine) ||
    getMarkdownTableLines(lines, getProtectedMarkdownLines(lines)).lines.size > 0 ||
    lines.filter((line) => line.trim().length > 0).length < 2
  ) {
    return normalized;
  }

  return lines
    .map((line) => line.trimEnd())
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n");
}

function unwrapDelimitedText(value: string, delimiter: string): string {
  let result = "";
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf(delimiter, cursor);
    if (start < 0) return result + value.slice(cursor);
    const end = value.indexOf(delimiter, start + delimiter.length);
    if (end < 0) return result + value.slice(cursor);
    result += value.slice(cursor, start) + value.slice(start + delimiter.length, end);
    cursor = end + delimiter.length;
  }
  return result;
}

function replaceMarkdownLinks(value: string): string {
  let result = "";
  let cursor = 0;
  while (cursor < value.length) {
    const labelStart = value.indexOf("[", cursor);
    if (labelStart < 0) return result + value.slice(cursor);
    const labelEnd = value.indexOf("](", labelStart + 1);
    const urlEnd = labelEnd < 0 ? -1 : value.indexOf(")", labelEnd + 2);
    if (labelEnd < 0 || urlEnd < 0) return result + value.slice(cursor);

    const imageMarker = labelStart > cursor && value[labelStart - 1] === "!" ? 1 : 0;
    result += value.slice(cursor, labelStart - imageMarker);
    result += value.slice(labelStart + 1, labelEnd);
    cursor = urlEnd + 1;
  }
  return result;
}

function stripMarkdownLinePrefix(line: string): string {
  let start = 0;
  while (start < 3 && (line[start] === " " || line[start] === "\t")) start += 1;
  const value = line.slice(start);
  if (value.startsWith(">")) return value.slice(1).trimStart();

  let headingLength = 0;
  while (value[headingLength] === "#") headingLength += 1;
  if (headingLength > 0 && headingLength <= 6 && value[headingLength]?.trim() === "") {
    return value.slice(headingLength).trimStart();
  }

  if (["-", "*", "+"].includes(value[0] ?? "") && value[1]?.trim() === "") {
    return value.slice(1).trimStart();
  }

  let digitCount = 0;
  while (value[digitCount] >= "0" && value[digitCount] <= "9") digitCount += 1;
  if (value[digitCount] === "." && value[digitCount + 1]?.trim() === "") {
      return value.slice(digitCount + 1).trimStart();
    }
    return line;
}

function stripHtmlTags(value: string): string {
  let result = "";
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf("<", cursor);
    if (start < 0) return result + value.slice(cursor);
    const end = value.indexOf(">", start + 1);
    if (end < 0) return result + value.slice(cursor);
    result += value.slice(cursor, start) + " ";
    cursor = end + 1;
  }
  return result;
}

export function getMarkdownPreview(content: string, maxLength = 180): string {
  const withoutLinks = replaceMarkdownLinks(
    unwrapDelimitedText(
      unwrapDelimitedText(normalizeMarkdownContent(content), "```"),
      "`",
    ),
  );
  const normalized = stripHtmlTags(
    withoutLinks
      .split("\n")
      .map((line) => stripMarkdownLinePrefix(line))
      .join("\n"),
  )
    .replace(/\|/g, " ")
    .replace(/\*\*|__|\*|_|~~/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength).trimEnd()}...`;
}

function MarkdownCodeBlock({
  code,
  children,
}: {
  code: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { copied, confirmCopy } = useCopyFeedback(1200);
  const handleCopy = () => {
    if (typeof navigator === "undefined" || navigator.clipboard == null) return;
    void navigator.clipboard.writeText(code).then(confirmCopy).catch(() => {});
  };

  const copyButtonLabel = copied ? t("common.markdown.copied") : t("common.markdown.copyCode");
  const CopyButtonIcon = copied ? CheckIcon : CopyIcon;

  return (
    <div className="chat-markdown-codeblock">
      <button
        type="button"
        className="chat-markdown-copy-button"
        onClick={handleCopy}
        title={copyButtonLabel}
        aria-label={copyButtonLabel}
      >
        <CopyButtonIcon className="size-3" />
      </button>
      {children}
    </div>
  );
}

function getNestedText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }

  if (Array.isArray(node)) {
    return node.map((child) => getNestedText(child)).join("");
  }

  if (isValidElement<{ children?: ReactNode }>(node)) {
    return getNestedText(node.props.children);
  }

  return "";
}

export function getCodeText(children: ReactNode): string {
  const childArray = Children.toArray(children);
  let codeElement: ReactNode = children;
  if (childArray.length > 0) {
    codeElement = childArray[0];
  }

  if (!isValidElement<{ children?: ReactNode }>(codeElement)) {
    return "";
  }

  return getNestedText(codeElement.props.children);
}

export type JsonBlockRenderer = (code: string, rawBlock: ReactNode, label: string) => ReactNode;

/** Whether the element is wider inside than it shows, kept current as it or its first child resizes. */
function useHorizontalOverflow() {
  const [overflows, setOverflows] = useState(false);
  const ref = useCallback((element: HTMLDivElement | null) => {
    if (element === null) return;
    const check = () => { setOverflows(element.scrollWidth > element.clientWidth + 1); };
    check();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(check);
    observer.observe(element);
    if (element.firstElementChild !== null) observer.observe(element.firstElementChild);
    return () => { observer.disconnect(); };
  }, []);
  return { ref, overflows };
}

interface MarkdownRendererContextValue {
  scrollableTableLabel: string;
  expandTableLabel: string;
  fullTableLabel: string;
  collapsedJsonLabel: string | undefined;
  renderJsonBlock: JsonBlockRenderer | undefined;
}

// Per-render values the hoisted renderers need; the renderers themselves stay module-level.
const MarkdownRendererContext = createContext<MarkdownRendererContextValue>({
  scrollableTableLabel: "",
  expandTableLabel: "",
  fullTableLabel: "",
  collapsedJsonLabel: undefined,
  renderJsonBlock: undefined,
});

const MARKDOWN_REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_REHYPE_PLUGINS = [rehypeCompactTables];
const MARKING_REHYPE_PLUGINS = [rehypeCompactTables, rehypeMarkHiddenCharacters];

// Keep renderer component types stable across renders, so code blocks and tables are not remounted.
const MARKDOWN_COMPONENTS = {
  a: function MarkdownLink({ href, node: _node, ref: _ref, ...props }) {
    return <a {...props} href={href} target="_blank" rel="noreferrer noopener" />;
  },
  img: ({ alt }) => alt,
  pre: function MarkdownPre({ children, node: _node, ...props }) {
    const { collapsedJsonLabel, renderJsonBlock } = useContext(MarkdownRendererContext);
    const code = getCodeText(children);
    const block = (
      <MarkdownCodeBlock code={code}>
        <pre {...props}>{children}</pre>
      </MarkdownCodeBlock>
    );
    const child = Children.toArray(children)[0];
    const languages = isValidElement<{ className?: string }>(child) ? (child.props.className ?? "").split(" ") : [];
    const untagged = !languages.some((name) => name.startsWith("language-"));
    const isJson = languages.includes("language-json") || (untagged && /^\s*[[{]/.test(code));
    if (!isJson) return block;
    if (renderJsonBlock !== undefined) return renderJsonBlock(code, block, collapsedJsonLabel ?? "");
    if (!collapsedJsonLabel) return block;
    return (
      <details className="my-3 min-w-0 rounded-lg border border-border bg-muted/30 p-3">
        <summary className="cursor-pointer text-sm font-medium text-muted-foreground">
          {collapsedJsonLabel}
        </summary>
        {block}
      </details>
    );
  },
  table: function MarkdownTable({ children, node, ref: _ref, ...props }) {
    const { scrollableTableLabel, expandTableLabel, fullTableLabel } = useContext(MarkdownRendererContext);
    const { t } = useTranslation();
    const { ref: scrollRef, overflows } = useHorizontalOverflow();
    const [expanded, setExpanded] = useState(false);
    const [showAllRows, setShowAllRows] = useState(false);
    const rootRef = useCallback((root: HTMLDivElement) => {
      const showAll = () => { setShowAllRows(true); };
      root.addEventListener(SHOW_FOLDED_ROWS_EVENT, showAll);
      return () => { root.removeEventListener(SHOW_FOLDED_ROWS_EVENT, showAll); };
    }, []);
    const hiddenColumns = readHiddenColumns(node?.properties);
    const rowCount = readRowCount(node?.properties);
    let rowToggleLabel = t("common.markdown.showAllRows", { count: rowCount });
    if (showAllRows) {
      rowToggleLabel = t("common.markdown.showFewerRows");
    }
    const collapsible = readCollapsible(node?.properties);
    const table = <table {...props}>{children}</table>;
    return (
      <div ref={rootRef} className="chat-markdown-table" data-collapsed={collapsible && !showAllRows ? "true" : undefined}>
        {overflows && (
          <button type="button" className="chat-markdown-table-expand" onClick={() => { setExpanded(true); }}>
            <Maximize2 aria-hidden="true" size={14} />
            {expandTableLabel}
          </button>
        )}
        <div ref={scrollRef} className="chat-markdown-table-scroll" role="region" aria-label={scrollableTableLabel} tabIndex={0}>
          {table}
        </div>
        {(collapsible || hiddenColumns.length > 0) && (
          <div className="chat-markdown-table-footer">
            {hiddenColumns.length > 0 && (
              <span className="chat-markdown-table-note" title={hiddenColumns.join(", ")} data-citation-skip="">
                {t("common.markdown.emptyColumns", { columns: hiddenColumns.join(", ") })}
              </span>
            )}
            {collapsible && (
              <button
                type="button"
                className="chat-markdown-table-rows"
                aria-expanded={showAllRows}
                onClick={() => { setShowAllRows((current) => !current); }}
              >
                {rowToggleLabel}
              </button>
            )}
          </div>
        )}
        <Dialog open={expanded} onOpenChange={setExpanded}>
          <DialogContent aria-describedby={undefined} className="max-w-[min(96vw,90rem)]">
            <DialogTitle>{fullTableLabel}</DialogTitle>
            <div className="chat-markdown min-w-0 text-sm">
              <div className="chat-markdown-table-scroll chat-markdown-table-dialog-scroll">{table}</div>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    );
  },
} satisfies Components;

const LINE_END = /\r\n?|\n|$/g;
const NOT_BLANK = /[^ \t\r\n]/;
const AFTER_INDENT = /[^ \t]/;
const AFTER_CONTAINERS = /[^\s>*+\-\d.)]/;
// `[label]:` or the end of a label from the line above; a label has at most 999 characters.
const DEFINITION = /^\[?(?:\\[^]|[^[\]\\]){0,999}\]:/;
// Raw HTML blocks that run past a blank line. Others end at one, so placeholders such as <host> keep splitting.
const RAW_HTML = /^<(?:[!?]|(?:script|pre|style|textarea)(?:[\s>]|$))/i;
// With a known tag name, the lines up to the next blank line are HTML for certain.
const HTML_BLOCK = /^<\/?(?!(?:pre|script|style)\b)[a-z\d]+[ \t/>]/i;
// Outside lists and HTML, a line that starts like this is always text.
const PLAIN_TEXT = /^[^\s\d<>#`~*+-]/;
const THEMATIC_BREAK = /^([-*])(?:[ \t]*\1){2,}[ \t]*$/;
// The list markers that can end a paragraph without a blank line.
const INTERRUPTING_MARKER = /^(?:[-*+]|1[.)])/;
// A whole document puts a newline between top-level blocks; joined streamed blocks match it.
const BLOCK_SEPARATOR = "\n";
// After a blank line these may still belong to the block above: indented content, list items, quotes.
const MAY_CONTINUE_BLOCK = /^(\s|[-*+](\s|$)|\d{1,9}[.)](\s|$)|>)/;

interface StreamedFence extends Pick<MarkdownFence, "marker" | "length"> {
  indent: number;
  /** The content column of the list item around the fence, 0 outside lists; null when it is not certain. */
  column: number | null;
  /** The fence may be text of an HTML block, which ends at a blank line. */
  inHtml: boolean;
}

/** What the lines read so far leave open. */
interface OpenBlocks {
  /** The content columns of the open list items. */
  columns: number[];
  /** `columns` may be wrong, for example after text that may or may not continue a list item. */
  unsure: boolean;
  paragraph: boolean;
  /** The last text was indented code. After it, also below a blank line, only a list that starts at 1 can open. */
  indentedCode: boolean;
  /** A "block" lasts to the next blank line, and "raw" can run past it; lines after "maybe" can also be Markdown. */
  html: "none" | "maybe" | "block" | "raw";
  fence: StreamedFence | null;
}

type LineKind = "code" | "text" | "unclear";

function columnAt(line: string, index: number): number {
  const before = line.slice(0, index);
  return before.includes("\t") ? getIndentColumns(before.replace(/[^\t ]/g, " ")) : index;
}

function parentColumn(open: OpenBlocks, column: number): number {
  return Math.max(0, ...open.columns.filter((item) => item <= column));
}

/** Closes the list items right of `column`. Text after a paragraph may instead continue the innermost one. */
function leaveListItems(open: OpenBlocks, column: number, startsBlock: boolean): boolean {
  const kept = open.columns.filter((item) => item <= column);
  const left = kept.length < open.columns.length;
  if (left && open.paragraph && !startsBlock) {
    open.unsure = true;
  } else if (left) {
    open.columns = kept;
    if (!open.unsure) open.html = "none";
  }
  if (open.columns.length === 0) open.unsure = false;
  return left;
}

/** Opens the list items that start on `line` and returns the index of the text after their markers. */
function enterListItems(open: OpenBlocks, line: string, start: number): number {
  let index = start;
  while (index < line.length) {
    const content = readListContentStart(`${line} `, index);
    const column = columnAt(line, index);
    if (content === undefined || column - parentColumn(open, column) > 3 || THEMATIC_BREAK.test(line.slice(index))) break;
    const left = leaveListItems(open, column, true);
    const interrupts = index === start && (open.paragraph || open.indentedCode) && !left && !INTERRUPTING_MARKER.test(line.slice(index));
    const isEmpty = content >= line.length;
    if (interrupts || isEmpty || open.html !== "none") open.unsure = true;
    const markerEnd = columnAt(line, index + line.slice(index, content).trimEnd().length);
    const contentColumn = columnAt(line, content);
    open.columns.push(isEmpty || contentColumn - markerEnd > 4 ? markerEnd + 1 : contentColumn);
    index = content;
  }
  return index;
}

function openFence(open: OpenBlocks, { marker, length }: MarkdownFence, indent: number): void {
  const parent = parentColumn(open, indent);
  const column = open.unsure || indent - parent > 3 ? null : parent;
  open.fence = { marker, length, indent, column, inHtml: open.html !== "none" };
  open.paragraph = false;
  open.indentedCode = false;
}

function openHtml(open: OpenBlocks, line: string, isBlock: boolean): void {
  const text = line.slice(Math.max(line.search(AFTER_CONTAINERS), 0));
  if (open.html === "raw" || !text.startsWith("<")) return;
  if (RAW_HTML.test(text)) open.html = "raw";
  else open.html = isBlock && !open.unsure ? "block" : "maybe";
}

function readTextLine(open: OpenBlocks, line: string): LineKind {
  if (open.columns.length === 0 && open.html === "none" && PLAIN_TEXT.test(line)) {
    open.paragraph = true;
    open.indentedCode = false;
    return "text";
  }
  const start = line.search(AFTER_INDENT);
  if (open.html === "block" && open.columns.every((item) => item <= columnAt(line, start))) return "text";
  const index = enterListItems(open, line, start);
  const isItem = index > start;
  const column = columnAt(line, index);
  const text = line.slice(index);
  const isIndentedCode = column - parentColumn(open, column) > 3;
  const isHtml = !isIndentedCode && HTML_BLOCK.test(text) && isMarkdownHtmlBlockLine(text);
  const fence = isIndentedCode && !open.unsure ? undefined : readFenceAt(line, index);
  if (!isItem) leaveListItems(open, column, isHtml || fence !== undefined);
  if (fence !== undefined) {
    openFence(open, fence, column);
    return isItem && open.unsure ? "unclear" : "text";
  }
  if (!isItem && column <= 3 && RAW_HTML.test(text)) return "unclear";
  openHtml(open, line, isHtml);
  open.paragraph = open.html !== "block";
  open.indentedCode = isIndentedCode;
  return "text";
}

/** Reads a line below an open fence; null when the line is outside, because it ends the list item around the fence. */
function readFencedLine(open: OpenBlocks, fence: StreamedFence, line: string): LineKind | null {
  if (!NOT_BLANK.test(line)) return fence.inHtml ? "unclear" : "code";
  const start = line.search(AFTER_INDENT);
  if (fence.column === 0 && line[start] !== fence.marker) return "code";
  const indent = columnAt(line, start);
  if (indent < (fence.column ?? fence.indent)) {
    open.fence = null;
    return fence.column === null ? "unclear" : null;
  }
  const end = readFenceAt(line, start);
  if (end?.marker !== fence.marker || end.length < fence.length || NOT_BLANK.test(line.slice(start + end.length))) return "code";
  if (indent > (fence.column ?? fence.indent) + 3) return "code";
  if (fence.column === null && indent > fence.indent) return "unclear";
  open.fence = null;
  return "code";
}

function readStreamedLine(open: OpenBlocks, line: string, startsBlock: boolean): LineKind {
  const fenced = open.fence === null ? null : readFencedLine(open, open.fence, line);
  if (fenced !== null) return fenced;
  if (!NOT_BLANK.test(line)) {
    open.paragraph = false;
    if (open.html !== "raw") open.html = "none";
    return "text";
  }
  if (startsBlock) open.html = "none";
  return readTextLine(open, line);
}

function isDefinition(line: string): boolean {
  return line.includes("]:") && DEFINITION.test(line.slice(line.search(AFTER_CONTAINERS)));
}

/**
 * Splits at blank lines that always end a block, outside code fences. From a line on where that is not certain, the
 * rest stays one block. Null when a link or footnote definition, which works across blocks, needs the whole document.
 */
function splitMarkdownBlocks(markdown: string): string[] | null {
  const open: OpenBlocks = { columns: [], unsure: false, paragraph: false, indentedCode: false, html: "none", fence: null };
  const blocks: string[] = [];
  let start = 0;
  // A byte order mark is not part of the first line.
  let offset = markdown.startsWith("\uFEFF") ? 1 : 0;
  let afterBlank = false;
  let kind: LineKind = "text";
  for (const lineEnd of markdown.matchAll(LINE_END)) {
    const line = markdown.slice(offset, lineEnd.index);
    const startsBlock = afterBlank && NOT_BLANK.test(line) && !MAY_CONTINUE_BLOCK.test(line);
    if (kind !== "unclear") kind = readStreamedLine(open, line, startsBlock);
    if (kind !== "code" && isDefinition(line)) return null;
    if (kind === "text" && startsBlock) {
      blocks.push(markdown.slice(start, offset - 1));
      start = offset;
    }
    offset = lineEnd.index + lineEnd[0].length;
    afterBlank = !NOT_BLANK.test(line);
  }
  blocks.push(markdown.slice(start));
  return blocks.filter((block) => NOT_BLANK.test(block));
}

const MarkdownBlock = memo(function MarkdownBlock({
  source,
  markHidden,
}: {
  source: string;
  markHidden: boolean;
}) {
  return (
    <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} rehypePlugins={markHidden ? MARKING_REHYPE_PLUGINS : MARKDOWN_REHYPE_PLUGINS} components={MARKDOWN_COMPONENTS}>
      {source}
    </ReactMarkdown>
  );
});

function MarkdownContentBlocks({
  blocks,
  fallbackContent,
  markHidden,
}: {
  blocks: readonly string[] | null;
  fallbackContent: string;
  markHidden: boolean;
}) {
  if (blocks === null) return <MarkdownBlock source={fallbackContent} markHidden={markHidden} />;
  return blocks.map((block, index) => (
    <Fragment key={index}>{index > 0 && BLOCK_SEPARATOR}<MarkdownBlock source={block} markHidden={markHidden} /></Fragment>
  ));
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  className,
  paragraphizeSoftBreaks = false,
  collapsedJsonLabel,
  renderJsonBlock,
  streaming = false,
  markHidden = false,
}: MarkdownContentProps) {
  const { t } = useTranslation();
  const rendererContext = {
    scrollableTableLabel: t("common.markdown.scrollableTable"),
    expandTableLabel: t("common.markdown.expandTable"),
    fullTableLabel: t("common.markdown.fullTable"),
    collapsedJsonLabel,
    renderJsonBlock,
  };
  const prepared = normalizeMarkdownContent(paragraphizeSoftBreaks ? paragraphizePlainTextSoftBreaks(content) : content);
  const blocks = streaming ? splitMarkdownBlocks(prepared) : null;

  return (
    <div
      className={cn(
        "chat-markdown w-full min-w-0 max-w-full break-words text-sm leading-relaxed text-foreground/85 [&_p]:break-words [&_li]:break-words [&_code]:break-words [&_pre]:max-w-full [&_pre]:overflow-x-auto",
        className,
      )}
    >
      <MarkdownRendererContext.Provider value={rendererContext}>
        <MarkdownContentBlocks blocks={blocks} fallbackContent={prepared} markHidden={markHidden} />
      </MarkdownRendererContext.Provider>
    </div>
  );
});

export default MarkdownContent;
