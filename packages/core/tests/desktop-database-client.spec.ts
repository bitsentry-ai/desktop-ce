import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DbClient, type DbRow } from "../src/features/desktop/desktop-database-client";
import { SqliteErrorEventsRepositoryAdapter } from "../src/features/error-sources/desktop-sqlite-error-events.adapter";
import { SqliteErrorIssuesRepositoryAdapter } from "../src/features/error-sources/desktop-sqlite-error-issues.adapter";

let directory: string;
let db: DbClient;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "db-client-"));
  db = new DbClient({ datasources: { db: { url: `file:${path.join(directory, "test.db")}` } } });
  await db.$executeRawUnsafe(`
    CREATE TABLE "GlobalVariable" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "key" TEXT NOT NULL,
      "value" TEXT,
      "valueRef" TEXT,
      "description" TEXT,
      "secure" INTEGER NOT NULL,
      "createdAt" DATETIME NOT NULL,
      "updatedAt" DATETIME NOT NULL
    );
    CREATE UNIQUE INDEX "GlobalVariable_key_key" ON "GlobalVariable"("key");
    CREATE TABLE "AuditLog" (
      "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
      "action" TEXT NOT NULL,
      "userId" INTEGER,
      "details" TEXT,
      "createdAt" DATETIME NOT NULL
    );
  `);
});

afterEach(async () => {
  await db.$disconnect();
  await rm(directory, { recursive: true, force: true });
});

describe("DbClient model delegates", () => {
  it("returns the inserted row with hydrated booleans and dates", async () => {
    const created = await db.globalVariable.create({
      data: { id: "v1", key: "region", value: "eu", secure: true },
    });

    expect(created).toMatchObject({ id: "v1", key: "region", value: "eu", secure: true });
    expect(created.createdAt).toBeInstanceOf(Date);
    expect(created.updatedAt).toBeInstanceOf(Date);
  });

  it("returns autoincrement rows from create", async () => {
    const first = await db.auditLog.create({ data: { action: "a" } });
    const second = await db.auditLog.create({ data: { action: "b" } });

    expect(first.id).toBe(1);
    expect(second).toMatchObject({ id: 2, action: "b" });
  });

  it("updates every matching row and returns the updated row", async () => {
    await db.globalVariable.create({ data: { id: "v1", key: "a", value: "1", secure: false } });

    const updated = await db.globalVariable.update({
      where: { key: "a" },
      data: { value: "2", secure: true },
    });

    expect(updated).toMatchObject({ id: "v1", value: "2", secure: true });
    expect(await db.globalVariable.findUnique({ where: { id: "v1" } })).toMatchObject({ value: "2", secure: true });
  });

  it("rejects an update or delete that matches nothing or has no where", async () => {
    await expect(db.globalVariable.update({ where: { id: "missing" }, data: { value: "x" } }))
      .rejects.toThrow("globalVariable.update target not found");
    await expect(db.globalVariable.update({ where: {}, data: { value: "x" } }))
      .rejects.toThrow("globalVariable.update requires where");
    await expect(db.globalVariable.delete({ where: { id: "missing" } }))
      .rejects.toThrow("globalVariable.delete target not found");
    await expect(db.globalVariable.delete({ where: {} }))
      .rejects.toThrow("globalVariable.delete requires where");
  });

  it("returns the existing row from an update with no fields on a table without updatedAt", async () => {
    await db.auditLog.create({ data: { action: "kept" } });

    expect(await db.auditLog.update({ where: { id: 1 }, data: {} })).toMatchObject({ id: 1, action: "kept" });
    expect(await db.auditLog.upsert({ where: { id: 1 }, create: { action: "new" }, update: {} }))
      .toMatchObject({ id: 1, action: "kept" });
    expect(await db.auditLog.count()).toBe(1);
  });

  it("upserts by updating a match and inserting otherwise", async () => {
    const inserted = await db.globalVariable.upsert({
      where: { key: "a" },
      create: { id: "v1", key: "a", value: "1", secure: false },
      update: { value: "ignored" },
    });
    const updated = await db.globalVariable.upsert({
      where: { key: "a" },
      create: { id: "v2", key: "a", value: "ignored", secure: false },
      update: { value: "2" },
    });

    expect(inserted).toMatchObject({ id: "v1", value: "1" });
    expect(updated).toMatchObject({ id: "v1", value: "2" });
    expect(await db.globalVariable.count()).toBe(1);
  });

  it("upserts the same key from concurrent callers without a unique conflict", async () => {
    const results = await Promise.all(
      ["v1", "v2", "v3"].map((id) =>
        db.globalVariable.upsert({
          where: { key: "a" },
          create: { id, key: "a", value: id, secure: false },
          update: { value: id },
        }),
      ),
    );

    expect(results.map((row) => row.id)).toEqual(["v1", "v1", "v1"]);
    expect(await db.globalVariable.findMany()).toEqual([expect.objectContaining({ id: "v1", value: "v3" })]);
  });

  it("returns the deleted row", async () => {
    await db.globalVariable.create({ data: { id: "v1", key: "a", value: "1", secure: true } });

    expect(await db.globalVariable.delete({ where: { id: "v1" } })).toMatchObject({ id: "v1", secure: true });
    expect(await db.globalVariable.count()).toBe(0);
  });

  it("filters, orders, pages, counts and selects", async () => {
    for (const [index, key] of ["c", "a", "b"].entries()) {
      await db.globalVariable.create({ data: { id: `v${String(index)}`, key, value: key, secure: index % 2 === 0 } });
    }

    expect(await db.globalVariable.count({ where: { secure: true } })).toBe(2);
    expect(await db.globalVariable.findMany({
      where: { key: { in: ["a", "b", "c"] } },
      orderBy: { key: "asc" },
      skip: 1,
      take: 1,
      select: { key: true },
    })).toEqual([{ key: "b" }]);
    expect(await db.globalVariable.findFirst({ where: { secure: false } })).toMatchObject({ key: "a", secure: false });
  });

  it("matches Drizzle filter edge cases: undefined, null, empty filter, in, not, like, paging, unknown keys", async () => {
    await db.globalVariable.create({ data: { id: "v1", key: "alpha", value: "one", description: null, secure: true } });
    await db.globalVariable.create({ data: { id: "v2", key: "beta", value: null, description: "second", secure: false } });

    expect(await db.globalVariable.findUnique({ where: { id: undefined } })).toBeNull();
    expect(await db.globalVariable.findMany({ where: { value: null } })).toHaveLength(1);
    expect(await db.globalVariable.findMany({ where: { value: { equals: null } } })).toHaveLength(1);
    expect(await db.globalVariable.findMany({ where: { value: { not: null } } })).toHaveLength(1);
    expect(await db.globalVariable.findMany({ where: { value: { not: "one" } } })).toEqual([]);
    expect(await db.globalVariable.findMany({ where: { key: { not: { startsWith: "al" } } } }))
      .toEqual([expect.objectContaining({ id: "v2" })]);
    expect(await db.globalVariable.findMany({ where: { key: { contains: "et" } } }))
      .toEqual([expect.objectContaining({ id: "v2" })]);
    expect(await db.globalVariable.findMany({ where: { key: { in: [] } } })).toEqual([]);
    expect(await db.globalVariable.findMany({ where: { key: {} } })).toEqual([]);
    expect(await db.globalVariable.findMany({ take: 0 })).toEqual([]);
    expect(await db.globalVariable.findMany({ orderBy: { key: "asc" }, skip: 0 })).toHaveLength(2);
    expect(await db.globalVariable.findMany({ where: { unknownField: "ignored" } })).toHaveLength(2);
    expect(await db.globalVariable.findMany({ select: { nonExistent: true } })).toEqual([{}, {}]);
    await expect(db.globalVariable.findMany({ skip: 1 })).rejects.toThrow();
  });

  it("binds NULL for absent columns on create and ignores unknown data keys", async () => {
    await db.$executeRawUnsafe(`
      CREATE TABLE "Setting" (
        "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
        "key" TEXT NOT NULL,
        "value" TEXT NOT NULL,
        "type" TEXT NOT NULL DEFAULT 'from_ddl',
        "description" TEXT,
        "userId" INTEGER,
        "createdAt" DATETIME,
        "updatedAt" DATETIME,
        "extraHiddenCol" TEXT DEFAULT 'leaked'
      );
    `);

    await expect(db.setting.create({ data: { key: "k1" } })).rejects.toThrow();
    const row = await db.setting.create({
      data: { key: "k1", value: "v1", extraHiddenCol: "ignored", bogus: "dropped" },
    });
    expect(row).toMatchObject({ key: "k1", value: "v1", type: "string" });
    expect(Object.hasOwn(row, "extraHiddenCol")).toBe(false);

    const projected = await db.setting.findMany({ where: { key: "k1" }, select: { key: true } });
    expect(projected).toEqual([{ key: "k1" }]);
  });

  it("serializes concurrent $transaction calls, rejects re-entry, and coordinates $batchSync/$executeBatch", async () => {
    await Promise.all([
      db.$transaction(async () => {
        await db.globalVariable.create({ data: { id: "t1", key: "tx1", value: "1", secure: false } });
        await Promise.resolve();
        await db.globalVariable.update({ where: { id: "t1" }, data: { value: "1b" } });
      }),
      db.$transaction(async () => {
        await db.globalVariable.create({ data: { id: "t2", key: "tx2", value: "2", secure: false } });
      }),
    ]);

    expect(await db.globalVariable.count()).toBe(2);

    await expect(
      db.$transaction(async () => {
        await db.$transaction(async () => undefined);
      }),
    ).rejects.toThrow("Cannot start a nested DbClient.$transaction");

    await expect(
      db.$transaction(async () => {
        await db.$executeBatch([
          {
            sql: `INSERT INTO "GlobalVariable" ("id", "key", "value", "secure", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)`,
            parameters: ["nested-batch", "nested-key", "v", 0, "2026-10-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z"],
          },
        ]);
        throw new Error("rollback outer");
      }),
    ).rejects.toThrow("rollback outer");
    expect(await db.globalVariable.findUnique({ where: { id: "nested-batch" } })).toBeNull();

    await expect(
      db.$batchSync(() => {
        void db.globalVariable.create({ data: { id: "t3", key: "tx3", value: "3", secure: false } });
        throw new Error("rollback sync");
      }),
    ).rejects.toThrow("rollback sync");
    expect(await db.globalVariable.findUnique({ where: { id: "t3" } })).toBeNull();

    let releaseOuter!: () => void;
    const outerGate = new Promise<void>((resolve) => {
      releaseOuter = resolve;
    });
    let batchFinishedBeforeOuter = false;
    const outerTx = db.$transaction(async () => {
      await db.globalVariable.create({ data: { id: "outer-tx", key: "outer-k", value: "v", secure: false } });
      await outerGate;
      throw new Error("outer failed");
    });
    await Promise.resolve();
    const concurrentBatch = db.$executeBatch([
      {
        sql: `INSERT INTO "GlobalVariable" ("id", "key", "value", "secure", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)`,
        parameters: ["surviving-batch", "survive-k", "ok", 0, "2026-10-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z"],
      },
    ]).then(() => {
      batchFinishedBeforeOuter = true;
    });
    await Promise.resolve();
    expect(batchFinishedBeforeOuter).toBe(false);
    releaseOuter();
    await expect(outerTx).rejects.toThrow("outer failed");
    await concurrentBatch;
    expect(await db.globalVariable.findUnique({ where: { id: "outer-tx" } })).toBeNull();
    expect(await db.globalVariable.findUnique({ where: { id: "surviving-batch" } }))
      .toMatchObject({ id: "surviving-batch", value: "ok" });
  });

  it("rejects non-SQLite object or array values on write instead of coercing to NULL", async () => {
    const invalidRow: DbRow = { id: "bad", key: "bad", secure: false };
    Reflect.set(invalidRow, "value", { nested: true });
    await expect(db.globalVariable.create({ data: invalidRow })).rejects.toThrow(TypeError);
  });

  it("keeps $batchSync behind queued transactions in FIFO order", async () => {
    const runFifoAtOffset = async (client: DbClient, tickOffset: number): Promise<string[]> => {
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const order: string[] = [];

      const first = client.$transaction(async () => {
        order.push("tx1");
        await firstGate;
      });
      await Promise.resolve();

      const second = client.$transaction(async () => {
        order.push("tx2");
        const id = `fifo-${String(tickOffset)}`;
        await client.globalVariable.create({ data: { id, key: id, value: "2", secure: false } });
      });

      releaseFirst();
      let delayed: Promise<void> = Promise.resolve();
      for (let tick = 0; tick < tickOffset; tick += 1) {
        delayed = delayed.then(() => undefined);
      }
      const third = delayed.then(() =>
        client.$batchSync(() => {
          order.push("batch3");
        }),
      );

      await Promise.all([first, second, third]);
      return order;
    };

    for (let tickOffset = 0; tickOffset < 5; tickOffset += 1) {
      expect(await runFifoAtOffset(db, tickOffset)).toEqual(["tx1", "tx2", "batch3"]);
    }
  });

  it("does not leak active transaction context into detached work running after commit", async () => {
    let allowDetached!: () => void;
    const detachedGate = new Promise<void>((resolve) => {
      allowDetached = resolve;
    });
    let detachedWork!: Promise<void>;

    await db.$transaction(async () => {
      await db.globalVariable.create({ data: { id: "ctx-1", key: "ctx-1", value: "1", secure: false } });
      detachedWork = detachedGate.then(async () => {
        await db.$transaction(async () => {
          await db.globalVariable.create({ data: { id: "ctx-2", key: "ctx-2", value: "2", secure: false } });
        });
        await db.$batchSync(() => {
          void db.globalVariable.create({ data: { id: "ctx-3", key: "ctx-3", value: "3", secure: false } });
        });
      });
    });

    allowDetached();
    await detachedWork;
    expect(await db.globalVariable.count()).toBe(3);
  });

  it("batches issue and event upserts synchronously alongside concurrent transactions", async () => {
    await db.$executeRawUnsafe(`
      CREATE TABLE "ErrorIssue" (
        "id" TEXT NOT NULL PRIMARY KEY, "sourceId" TEXT NOT NULL, "externalIssueId" TEXT NOT NULL,
        "externalShortId" TEXT, "title" TEXT NOT NULL, "culprit" TEXT, "type" TEXT, "metadata" TEXT,
        "projectIdentifier" TEXT, "level" TEXT NOT NULL, "status" TEXT NOT NULL, "isUnhandled" INTEGER,
        "firstSeen" DATETIME NOT NULL, "lastSeen" DATETIME NOT NULL, "eventCount" INTEGER NOT NULL DEFAULT 1,
        "userCount" INTEGER, "tags" TEXT, "environment" TEXT, "release" TEXT, "platform" TEXT,
        "additionalMetadata" TEXT, "diagnosisStatus" TEXT, "diagnosisResult" TEXT,
        "createdAt" DATETIME NOT NULL, "updatedAt" DATETIME NOT NULL
      );
      CREATE UNIQUE INDEX "ErrorIssue_sourceId_externalIssueId_key" ON "ErrorIssue"("sourceId", "externalIssueId");
      CREATE TABLE "ErrorEvent" (
        "id" TEXT NOT NULL PRIMARY KEY, "sourceId" TEXT NOT NULL, "issueId" TEXT NOT NULL,
        "externalEventId" TEXT NOT NULL, "timestamp" DATETIME NOT NULL, "message" TEXT,
        "exceptionType" TEXT, "exceptionValue" TEXT, "exceptionMechanism" TEXT, "stacktrace" TEXT,
        "inAppFrames" TEXT, "tags" TEXT, "contexts" TEXT, "userContext" TEXT, "requestContext" TEXT,
        "environment" TEXT, "release" TEXT, "serverName" TEXT, "traceId" TEXT, "requestId" TEXT,
        "transactionName" TEXT, "additionalMetadata" TEXT, "createdAt" DATETIME NOT NULL, "updatedAt" DATETIME NOT NULL
      );
      CREATE UNIQUE INDEX "ErrorEvent_sourceId_externalEventId_key" ON "ErrorEvent"("sourceId", "externalEventId");
    `);

    const issuesRepo = new SqliteErrorIssuesRepositoryAdapter(db);
    const eventsRepo = new SqliteErrorEventsRepositoryAdapter(db);
    const now = "2026-10-01T10:00:00.000Z";

    const firstIssues = await issuesRepo.upsertMany([
      { sourceId: "s1", externalIssueId: "i1", title: "Issue 1", level: "error", status: "unresolved", firstSeen: now, lastSeen: now, eventCount: 1 },
      { sourceId: "s1", externalIssueId: "i2", title: "Issue 2", level: "error", status: "unresolved", firstSeen: now, lastSeen: now, eventCount: 2 },
    ]);
    expect(firstIssues).toHaveLength(2);

    const updatedIssues = await issuesRepo.upsertMany([
      { sourceId: "s1", externalIssueId: "i1", title: "Issue 1 updated", level: "error", status: "resolved", firstSeen: now, lastSeen: now, eventCount: 5 },
    ]);
    expect(updatedIssues[0].id).toBe(firstIssues[0].id);
    expect(updatedIssues[0].title).toBe("Issue 1 updated");

    await Promise.all([
      eventsRepo.upsertMany([
        { sourceId: "s1", issueId: firstIssues[0].id, externalEventId: "e1", timestamp: now, message: "m1" },
        { sourceId: "s1", issueId: firstIssues[0].id, externalEventId: "e2", timestamp: now, message: "m2" },
      ]),
      eventsRepo.upsertMany([
        { sourceId: "s1", issueId: firstIssues[1].id, externalEventId: "e3", timestamp: now, message: "m3" },
        { sourceId: "s1", issueId: firstIssues[0].id, externalEventId: "e1", timestamp: now, message: "m1-updated" },
      ]),
      db.$transaction(async () => {
        await db.globalVariable.create({ data: { id: "concurrent-tx", key: "k", value: "v", secure: false } });
      }),
    ]);

    expect(await db.errorEvent.count()).toBe(3);
    expect(await db.errorEvent.findUnique({ where: { sourceId: "s1", externalEventId: "e1" } }))
      .toMatchObject({ message: "m1-updated" });
    expect(await db.globalVariable.count()).toBe(1);
  });
});

describe("DbClient while another connection holds the database", () => {
  it("says what happened and what to do, without SQLite's own text", async () => {
    const other = new DbClient({ datasources: { db: { url: `file:${path.join(directory, "test.db")}` } } });
    await other.$executeRawUnsafe("BEGIN IMMEDIATE");
    await db.$executeRawUnsafe("PRAGMA busy_timeout = 1");
    const sql = `DELETE FROM "GlobalVariable"`;

    for (const attempt of [
      () => db.globalVariable.deleteMany(),
      async () => db.$executeRawUnsafe(sql),
      async () => db.$executeRaw(sql),
      () => db.$executeBatch([{ sql, parameters: [] }]),
      () => db.$transaction(async () => db.$executeRaw(sql)),
    ]) {
      await expect(attempt()).rejects.toThrow("because another BitSentry window or command is using it. Wait a moment, then try again.");
    }
    await other.$disconnect();
  });
});
