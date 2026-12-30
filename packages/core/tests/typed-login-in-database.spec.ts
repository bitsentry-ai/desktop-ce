import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { DbClient } from "../src/features/desktop/desktop-database-client";
import { RunbookExecutionService } from "../src/features/runbooks/desktop-runbook-execution.service";
import { SqliteRunbookResultStore } from "../src/features/runbooks/desktop-runbook-result.store";
import type { RunbookRecord } from "../src/features/runbooks/desktop-runbook.types";

interface SavedRun {
  status: string;
  runbookContextJson: string;
}

interface SavedContext {
  actions: Array<{ id: string; payload: { headers?: Array<{ key: string; value: string }>; body?: string } }>;
}

const login = "typed-login-4711";

const runbook: RunbookRecord = {
  id: "status", title: "Update status", description: "", revisionNumber: 1, createdAt: "", updatedAt: "",
  actions: [
    {
      id: "first", type: "http", title: "First", method: "GET", url: "https://status.example.test/first",
      headers: [
        { key: "Authorization", value: `Bearer ${login}` },
        { key: "X-Api-Key", value: "{{globals.token}}" },
        { key: "X-Region", value: "eu-west" },
      ],
    },
    { id: "second", type: "http", title: "Second", method: "POST", url: "https://status.example.test/second", body: `{"token":"${login}"}` },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

it("does not write a login that is typed into the headers of an HTTP step to the saved run", async () => {
  const fetched = vi.fn<typeof fetch>(async () => new Response(`Received ${login}`));
  vi.stubGlobal("fetch", fetched);
  const directory = await mkdtemp(path.join(os.tmpdir(), "typed-login-"));
  const db = new DbClient({ datasources: { db: { url: `file:${path.join(directory, "profile.db")}` } } });
  try {
    await db.$executeRawUnsafe(`
      CREATE TABLE "InvestigationSession" ("id" TEXT PRIMARY KEY, "runbookId" TEXT, "runbookVersionId" TEXT, "runbookTitle" TEXT,
        "runbookRequestKey" TEXT, "runbookRevisionNumber" INTEGER, "runbookContextJson" TEXT, "executionId" TEXT, "incidentThreadId" TEXT,
        "executionSnapshotJson" TEXT, "status" TEXT, "startedAt" TEXT, "completedAt" TEXT, "prompt" TEXT, "createdAt" TEXT, "updatedAt" TEXT);
      CREATE TABLE "RunbookExecutionControl" ("executionId" TEXT PRIMARY KEY, "ownerId" TEXT, "heartbeatAt" TEXT, "cancelRequestedAt" TEXT,
        "completedAt" TEXT, "createdAt" TEXT, "updatedAt" TEXT);
      CREATE TABLE "RunbookExecutionEventJournal" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "executionId" TEXT, "eventId" TEXT, "resultId" TEXT,
        "expectedSnapshotVersion" INTEGER, "acceptedSnapshotVersion" INTEGER, "acceptedAt" TEXT, UNIQUE ("executionId", "eventId"));
      CREATE TABLE "AuditLog" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "action" TEXT, "userId" INTEGER, "details" TEXT, "createdAt" TEXT);
    `);
    const service = new RunbookExecutionService(
      { getRunbookOrThrow: async () => runbook } as never,
      { loadResolvedGlobals: async () => ({ definitions: [{ key: "token", value: "global-token-1" }], values: { token: "global-token-1" } }) } as never,
      {} as never,
      {} as never,
      new SqliteRunbookResultStore(db),
      () => null,
      { edition: "pro" },
      {} as never,
      {} as never,
    );
    const readRows = () => db.$queryRawUnsafe<SavedRun>(`SELECT * FROM "InvestigationSession"`);

    await service.start(runbook.id, {});
    await vi.waitFor(async () => { expect((await readRows())[0]?.status).toBe("completed"); }, { timeout: 5000 });
    await service.destroy();

    expect(new Headers(fetched.mock.calls[0][1]?.headers).get("authorization")).toBe(`Bearer ${login}`);
    expect(String(fetched.mock.calls[1][1]?.body)).toContain(login);

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(login);

    const { actions } = JSON.parse(rows[0].runbookContextJson) as SavedContext;
    expect(actions.map(({ id }) => id)).toEqual(["first", "second"]);
    expect(actions[0].payload.headers).toEqual([
      { key: "Authorization", value: "[hidden]" },
      { key: "X-Api-Key", value: "{{globals.token}}" },
      { key: "X-Region", value: "eu-west" },
    ]);
    expect(actions[1].payload.body).toBe('{"token":"[hidden]"}');
  } finally {
    await db.$disconnect();
    await rm(directory, { recursive: true, force: true });
  }
});
