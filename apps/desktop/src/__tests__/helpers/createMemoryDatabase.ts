import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DbClient } from "@bitsentry-ce/core/features/desktop/desktop-database-client";
import {
  closeDatabase,
  configureDesktopDatabaseRuntime,
  initializeDatabase,
} from "@bitsentry-ce/desktop-cli/runtime/database-index";
import { setRuntimeUserDataPath } from "@bitsentry-ce/desktop-cli/runtime/runtime-paths";

let schema: Promise<string> | undefined;

/** Lets the app's migrations build a throwaway profile once, and keeps the SQL of its tables and indexes. */
async function readAppSchema(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "memory-database-"));
  try {
    configureDesktopDatabaseRuntime({ seedDefaults: async () => {} });
    setRuntimeUserDataPath(directory);
    const app = await initializeDatabase();
    const objects = await app.$queryRawUnsafe<{ sql: string }>(
      `SELECT "sql" FROM sqlite_master WHERE "sql" IS NOT NULL AND "name" NOT LIKE 'sqlite_%'`,
    );
    return objects.map((object) => `${object.sql};`).join("\n");
  } finally {
    await closeDatabase();
    setRuntimeUserDataPath(null);
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * An empty database with the app's schema that lives in memory. It is the app's own client, so a test can put
 * rows in it and read back what the code stored, whatever queries the code runs.
 */
export async function createMemoryDatabase(): Promise<DbClient> {
  schema ??= readAppSchema();
  const database = new DbClient({ datasources: { db: { url: ":memory:" } } });
  await database.$executeRawUnsafe(await schema);
  return database;
}
