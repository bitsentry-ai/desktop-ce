import type {
  RunbookImportSummary,
  RunbookRecord,
} from "../../services";
import type { DesktopNativeDialogFilter } from "../../services/desktop-api";

export const RUNBOOKS_KEY = "bitsentry_runbooks";

export const RUNBOOK_ARTIFACT_FILE_FILTERS: DesktopNativeDialogFilter[] = [
  {
    name: "Runbook Artifacts",
    extensions: ["yaml", "yml", "json"],
  },
  {
    name: "YAML",
    extensions: ["yaml", "yml"],
  },
  {
    name: "JSON",
    extensions: ["json"],
  },
];

export function getRunbookIdsToExport(
  runbooks: RunbookRecord[],
  targetRunbookId: string | undefined,
): string[] {
  if (targetRunbookId === undefined) {
    return runbooks.map((runbook) => runbook.id);
  }

  const availableIds = new Set(runbooks.map((runbook) => runbook.id));
  if (!availableIds.has(targetRunbookId)) {
    return [];
  }

  return [targetRunbookId];
}

export function getRunbookExportTitle(
  runbooks: RunbookRecord[],
  idsToExport: string[],
): string | undefined {
  if (idsToExport.length !== 1) {
    return undefined;
  }

  return runbooks.find((runbook) => runbook.id === idsToExport[0])?.title;
}

export function replaceRunbookInList(
  runbooks: RunbookRecord[],
  updated: RunbookRecord,
): RunbookRecord[] {
  if (!runbooks.some((runbook) => runbook.id === updated.id)) {
    return [updated, ...runbooks];
  }

  return runbooks.map((runbook) => {
    if (runbook.id === updated.id) {
      return updated;
    }

    return runbook;
  });
}

export function readStoredRunbooks(): RunbookRecord[] {
  try {
    const raw = localStorage.getItem(RUNBOOKS_KEY);
    if (raw === null || raw.length === 0) {
      return [];
    }

    return JSON.parse(raw) as RunbookRecord[];
  } catch {
    return [];
  }
}

export function createRunbooksExportFilename(runbookTitle?: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  let prefix = toKebabCase(runbookTitle ?? "");
  if (prefix.length === 0) {
    prefix = "runbooks";
  }
  return `${prefix}-${timestamp}.yaml`;
}

export function summarizeImportResult(summary: RunbookImportSummary): string {
  return `${String(summary.imported)} imported, ${String(summary.skipped)} skipped, ${String(summary.failed)} failed`;
}

function toKebabCase(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = normalized.length;
  while (normalized[start] === "-") start += 1;
  while (end > start && normalized[end - 1] === "-") end -= 1;
  return normalized.slice(start, end);
}
