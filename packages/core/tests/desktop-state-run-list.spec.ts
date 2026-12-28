import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { DbClient } from "../src/features/desktop/desktop-database-client";
import { createDesktopStateHandlers } from "../src/features/desktop-state/desktop-state.handlers";

const startedAt = "2026-10-01T10:00:00.000Z";
const empty = { runbooks: [], results: [] };

it("keeps the run list right on later starts, also from a broken saved list, with the transcript of a run that has no execution id", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "run-list-"));
  const db = new DbClient({ datasources: { db: { url: `file:${path.join(directory, "profile.db")}` } } });
  db.clearWindowStorage = () => Promise.resolve();
  await db.$executeRawUnsafe(`
    CREATE TABLE "LegacyImportLedger" ("key" TEXT PRIMARY KEY, "importedAt" TEXT, "payloadJson" TEXT);
    CREATE TABLE "Runbook" ("id" TEXT PRIMARY KEY, "title" TEXT, "description" TEXT, "idleTimeout" INTEGER, "revisionNumber" INTEGER,
      "createdAt" TEXT, "updatedAt" TEXT, "deletedAt" TEXT);
    CREATE TABLE "RunbookAction" ("id" TEXT PRIMARY KEY, "runbookId" TEXT, "sortOrder" INTEGER, "type" TEXT, "title" TEXT, "command" TEXT,
      "prompt" TEXT, "llmProviderKey" TEXT, "llmModel" TEXT, "url" TEXT, "method" TEXT, "headersJson" TEXT, "body" TEXT, "query" TEXT,
      "sourceId" TEXT, "parametersJson" TEXT, "logFilterJson" TEXT, "createdAt" TEXT, "updatedAt" TEXT);
    CREATE TABLE "InvestigationSession" ("id" TEXT PRIMARY KEY, "runbookId" TEXT, "runbookVersionId" TEXT, "runbookTitle" TEXT,
      "runbookRequestKey" TEXT, "runbookRevisionNumber" INTEGER, "runbookContextJson" TEXT, "executionId" TEXT, "incidentThreadId" TEXT,
      "executionSnapshotJson" TEXT, "status" TEXT, "startedAt" TEXT, "completedAt" TEXT, "prompt" TEXT, "createdAt" TEXT, "updatedAt" TEXT);
  `);
  const save = (id: string, executionId: string | null, status: string, updatedAt: string) => {
    const step = { actionId: "a", order: 1, type: "shell", title: "Read df", status, output: `output of ${id}` };
    const executionSnapshotJson = JSON.stringify({ executionId: id, runbookId: "r", runbookTitle: "Disk", status, startedAt, steps: [step] });
    const row = { id, runbookId: "r", runbookTitle: "Disk", executionId, executionSnapshotJson, status, startedAt, prompt: "", createdAt: startedAt, updatedAt };
    return db.investigationSession.upsert({ where: { id }, create: row, update: row });
  };
  const start = () => createDesktopStateHandlers(db)["desktopState:bootstrap"](empty);
  try {
    await save("imported", null, "completed", startedAt);
    await save("current", "22222222-2222-4222-8222-222222222222", "running", startedAt);
    await start();
    await save("current", "22222222-2222-4222-8222-222222222222", "completed", "2026-10-01T10:05:00.000Z");

    const { results, resultTraces } = await start();

    expect(results.map(({ id, status, stepCount, completedStepCount }) => [id, status, stepCount, completedStepCount]).sort()).toEqual([
      ["current", "completed", 1, 1],
      ["imported", "completed", 1, 1],
    ]);
    expect(Object.keys(resultTraces)).toEqual(["imported"]);
    expect(resultTraces.imported.execution?.steps[0]?.output).toBe("output of imported");

    await db.$executeRawUnsafe(`UPDATE "LegacyImportLedger" SET "payloadJson" = '{}' WHERE "key" LIKE 'run-list%'`);
    expect((await start()).results).toEqual(results);
  } finally {
    await db.$disconnect();
    await rm(directory, { recursive: true, force: true });
  }
});
