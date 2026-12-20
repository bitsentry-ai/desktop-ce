import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DbClient } from "../src/features/desktop/desktop-database-client";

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
});
