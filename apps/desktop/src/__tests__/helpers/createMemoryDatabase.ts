import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import log from "electron-log";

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
  // The app logs its database start, which would add lines to the developer's own log file.
  const fileLogLevel = log.transports.file.level;
  log.transports.file.level = false;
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
    setRuntimeUserDataPath(process.env.BITSENTRY_USER_DATA_DIR);
    log.transports.file.level = fileLogLevel;
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * An empty database with the app's schema that lives in memory. It is the app's own client, so a test can put
 * rows in it and read back what the code stored, whatever queries the code runs. The first call opens and closes
 * the app's database, so do not use this in a spec that opens that database itself.
 */
export async function createMemoryDatabase(): Promise<DbClient> {
  schema ??= readAppSchema();
  // Awaited before the client opens, so a failure here is reported once and is not left unhandled.
  const sql = await schema;
  const database = new DbClient({ datasources: { db: { url: ":memory:" } } });
  await database.$executeRawUnsafe(sql);
  return database;
}
