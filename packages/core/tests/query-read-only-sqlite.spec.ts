import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { queryReadOnlySqlite } from "../src/features/desktop/query-read-only-sqlite";

const rowSchema = z.object({ id: z.number(), name: z.string() });

let folder: string;
let dbPath: string;
let writer: Database.Database;

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "read-only-sqlite-"));
  dbPath = path.join(folder, "other-tool.db");
  writer = new Database(dbPath);
  writer.pragma("journal_mode = WAL");
  writer.pragma("wal_autocheckpoint = 0");
  writer.exec("CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)");
  writer.prepare("INSERT INTO item (id, name) VALUES (?, ?)").run(1, "first");
});

afterEach(async () => {
  writer.close();
  await rm(folder, { recursive: true, force: true });
});

describe("queryReadOnlySqlite", () => {
  it("reads rows still in the write-ahead log and drops rows that do not match", async () => {
    writer.prepare("INSERT INTO item (id, name) VALUES (?, ?)").run(2, "second");
    writer.prepare("INSERT INTO item (id, name) VALUES (?, ?)").run(3, null);

    const result = await queryReadOnlySqlite({
      dbPath,
      sql: "SELECT id, name FROM item WHERE id >= ? ORDER BY id",
      parameters: [1],
      row: rowSchema,
    });

    expect(result).toEqual({ rows: [{ id: 1, name: "first" }, { id: 2, name: "second" }], invalidRows: 1 });
  });

  it("refuses a statement that would write and leaves the file as it was", async () => {
    await expect(
      queryReadOnlySqlite({ dbPath, sql: "INSERT INTO item (id, name) VALUES (9, 'x')", row: rowSchema }),
    ).rejects.toThrow(`Could not read ${dbPath}`);
    await expect(queryReadOnlySqlite({ dbPath, sql: "DELETE FROM item", row: rowSchema })).rejects.toThrow();

    expect(writer.prepare("SELECT count(*) AS count FROM item").get()).toEqual({ count: 1 });
  });

  it("stops a query that runs past its time limit", async () => {
    const slow = `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 1000000000)
      SELECT count(*) AS id, 'n' AS name FROM n`;

    await expect(queryReadOnlySqlite({ dbPath, sql: slow, row: rowSchema, timeoutMs: 100 })).rejects.toThrow(
      "took longer than 100 ms",
    );
  });

  it("fails at once when the reader stops without an answer", async () => {
    const exitingDriver = path.join(folder, "exiting-driver.cjs");
    await writeFile(exitingDriver, "process.exit(3)\n");
    const started = Date.now();

    await expect(
      queryReadOnlySqlite({ dbPath, sql: "SELECT 1", row: rowSchema, timeoutMs: 10_000, driverPath: exitingDriver }),
    ).rejects.toThrow("stopped before it answered");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
