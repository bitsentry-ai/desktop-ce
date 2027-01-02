import type { JsonObject } from "../../shared/json";
import {
  countLabel,
  formatDate,
  formatOptionalPair,
  formatReturnedLine,
  primitiveString,
  pushLine,
  toCount,
  unknownRecord,
} from "./external-source-query-format";
import { DEFAULT_EXTERNAL_SOURCE_QUERY_LIMIT } from "./external-source-query.schemas";
import { normalizeExceptionListEntries } from "./posthog-hogql";

type PostHogIssueRecord = JsonObject;

function formatIssueIdentifier(issue: PostHogIssueRecord): string {
  const fingerprint = primitiveString(issue.fingerprint);
  if (fingerprint !== null) return fingerprint;
  const id = primitiveString(issue.id);
  if (id !== null) return id;
  return "(unknown fingerprint)";
}

function deriveTitleFromMetadata(issue: PostHogIssueRecord): string | null {
  const metadata = unknownRecord(issue.metadata);
  if (metadata === undefined) return null;

  const entries = normalizeExceptionListEntries(metadata.exception_list);
  for (const entry of entries) {
    const exceptionType = primitiveString(entry.type);
    const message =
      primitiveString(entry.value) ?? primitiveString(entry.message);
    const title = titleFromExceptionParts(exceptionType, message);
    if (title !== null) return title;
  }

  return null;
}

function titleFromExceptionParts(
  exceptionType: string | null,
  message: string | null,
): string | null {
  if (exceptionType !== null && message !== null)
    return `${exceptionType}: ${message}`;
  return message ?? exceptionType;
}

function postHogIssueRecord(value: unknown): PostHogIssueRecord {
  return unknownRecord(value) ?? {};
}

function issueTitle(issue: PostHogIssueRecord): string {
  return (
    primitiveString(issue.title) ??
    primitiveString(issue.exceptionType) ??
    primitiveString(issue.message) ??
    deriveTitleFromMetadata(issue) ??
    "Untitled exception"
  );
}

function formatPostHogIssue(issue: PostHogIssueRecord, index: number): string {
  const eventCount = toCount(issue.count ?? issue.eventCount);
  const userCount = toCount(issue.userCount);
  const lines = [
    `${String(index + 1)}. ${issueTitle(issue)}`,
    `Fingerprint: ${formatIssueIdentifier(issue)}`,
  ];

  pushLine(
    lines,
    formatOptionalPair(
      "Level / Status",
      primitiveString(issue.level),
      primitiveString(issue.status),
    ),
  );
  pushLine(
    lines,
    formatOptionalPair(
      "Project / Environment",
      primitiveString(issue.projectIdentifier),
      primitiveString(issue.environment),
    ),
  );
  pushLine(
    lines,
    formatOptionalPair(
      "Events / Users",
      countLabel(eventCount),
      countLabel(userCount),
    ),
  );
  pushLine(
    lines,
    formatOptionalPair(
      "First seen / Last seen",
      formatDate(issue.firstSeen),
      formatDate(issue.lastSeen),
    ),
  );

  return lines.join("\n");
}

export function formatPostHogExternalSourceQueryResults(input: {
  sourceName: string;
  sourceType?: string;
  query: string;
  issues: unknown[];
  hasMore: boolean;
  limit?: number;
}): string {
  const limit = input.limit ?? DEFAULT_EXTERNAL_SOURCE_QUERY_LIMIT;
  const header = [
    "External Source Query Results",
    `Source: ${input.sourceName}`,
    `Provider: ${input.sourceType ?? "posthog"}`,
    `Query: ${input.query}`,
    formatReturnedLine(input.issues.length, input.hasMore, limit),
  ];

  if (input.issues.length === 0) {
    return [...header, "", "No matching exceptions found."].join("\n");
  }

  const formattedIssues = input.issues.map((rawIssue, index) =>
    formatPostHogIssue(postHogIssueRecord(rawIssue), index),
  );

  return [...header, "", ...formattedIssues].join("\n\n");
}
