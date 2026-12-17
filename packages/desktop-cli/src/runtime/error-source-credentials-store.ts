import { chmod, mkdir, open, readFile, rename, rm } from "fs/promises";
import { randomUUID } from "crypto";
import path from "path";

import {
  type ErrorSourceCredentials,
  type ErrorSourceCredentialsStore as ErrorSourceCredentialsStoreContract,
} from "@bitsentry-ce/core/features/error-sources";
import type { DbClient, DbRow, SqliteCellValue } from "@bitsentry-ce/core/features/desktop/desktop-database-client";

type StoredCredential = { encryptedValue: string };
type CredentialsFile = { version: 1; sources: Record<string, StoredCredential> };

const STORE_DISPLAY_PATH = "auth/error-sources.json";
const RECONNECT_HINT = "Reconnect the data source to save new tokens.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
}

function removeCredential(
  sources: Record<string, StoredCredential>,
  sourceId: string,
): Record<string, StoredCredential> {
  return Object.fromEntries(
    Object.entries(sources).filter(([key]) => key !== sourceId),
  );
}

function emptyStore(): CredentialsFile {
  return { version: 1, sources: {} };
}

function normalizeToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Raised when the error-source credentials store cannot be read or parsed. */
export class ErrorSourceCredentialsReadError extends Error {
  readonly corrupt: boolean;

  constructor(message: string, options?: { cause?: unknown; corrupt?: boolean }) {
    super(message, options);
    this.name = "ErrorSourceCredentialsReadError";
    this.corrupt = options?.corrupt === true;
  }
}

/** Raised when OS keychain / safeStorage encryption is unavailable. */
export class ErrorSourceCredentialsKeychainError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ErrorSourceCredentialsKeychainError";
  }
}

/** Raised when stored error-source credentials fail decryption or decoding. */
export class ErrorSourceCredentialsDecryptError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ErrorSourceCredentialsDecryptError";
  }
}

function parseStore(parsed: unknown): CredentialsFile {
  if (!isRecord(parsed)) {
    throw new Error("Expected credentials store root to be an object.");
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    throw new Error("Unsupported credentials store version.");
  }
  const store = emptyStore();
  if (parsed.sources === undefined) return store;
  if (!isRecord(parsed.sources)) {
    throw new Error("Expected credentials store sources to be an object.");
  }
  for (const [sourceId, entry] of Object.entries(parsed.sources)) {
    if (!isRecord(entry)) continue;
    const encryptedValue = entry.encryptedValue;
    if (typeof encryptedValue !== "string" || encryptedValue.length === 0) continue;
    store.sources[sourceId] = { encryptedValue };
  }
  return store;
}

async function readStore(storePath: string): Promise<CredentialsFile> {
  let raw: string;
  try {
    raw = await readFile(storePath, "utf8");
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") {
      return emptyStore();
    }
    const code = readErrorCode(error) ?? "unknown error";
    throw new ErrorSourceCredentialsReadError(
      `Failed to read ${STORE_DISPLAY_PATH} (${code}).`,
      { cause: error },
    );
  }

  try {
    return parseStore(JSON.parse(raw));
  } catch (error) {
    throw new ErrorSourceCredentialsReadError(
      `${STORE_DISPLAY_PATH} is damaged and cannot be read.`,
      { cause: error, corrupt: true },
    );
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeStore(
  storePath: string,
  data: CredentialsFile,
  renameFile: typeof rename,
): Promise<void> {
  const directory = path.dirname(storePath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(directory, 0o700);
  const temporaryPath = `${storePath}.tmp-${randomUUID()}`;
  try {
    const file = await open(temporaryPath, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(data, null, 2), "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    if (process.platform !== "win32") await chmod(temporaryPath, 0o600);
    await renameFile(temporaryPath, storePath);
    if (process.platform !== "win32") await syncDirectory(directory);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

/** The encryption backend for error-source credentials, such as Electron's `safeStorage`. */
export interface ErrorSourceCredentialEncryption {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
  getSelectedStorageBackend?(): string
}

async function readStoreForWrite(storePath: string): Promise<CredentialsFile> {
  try {
    return await readStore(storePath);
  } catch (error) {
    if (!(error instanceof ErrorSourceCredentialsReadError) || !error.corrupt) {
      throw error;
    }
    const quarantinePath = `${storePath}.corrupt-${String(Date.now())}`;
    await rename(storePath, quarantinePath).catch(() => undefined);
    return emptyStore();
  }
}

/** Keeps error-source OAuth tokens encrypted in `auth/error-sources.json` under the user data folder. */
export class ErrorSourceCredentialsStore implements ErrorSourceCredentialsStoreContract {
  private readonly storePath: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly pendingMigrationErrors = new Map<string, Error>();

  constructor(
    userDataPath: string,
    private readonly encryption: ErrorSourceCredentialEncryption,
    private readonly renameFile: typeof rename = rename,
  ) {
    this.storePath = path.join(userDataPath, "auth", "error-sources.json");
  }

  /** Remembers why a legacy row could not move here, so `get` reports it instead of returning no tokens. */
  recordMigrationFailure(sourceId: string, error: Error): void {
    this.pendingMigrationErrors.set(sourceId, error);
  }

  private assertEncryptionAvailable(): void {
    if (process.platform === "linux" && this.encryption.getSelectedStorageBackend?.() === "basic_text") {
      throw new ErrorSourceCredentialsKeychainError(
        "Encrypted credential storage requires a system keyring on Linux. Install and unlock GNOME Keyring or KWallet, then restart BitSentry.",
      );
    }
    if (!this.encryption.isEncryptionAvailable()) {
      throw new ErrorSourceCredentialsKeychainError(
        "Encrypted credential storage is unavailable on this device. Unlock your system keychain and restart BitSentry.",
      );
    }
  }

  private async withSerializedWrite<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async get(sourceId: string): Promise<ErrorSourceCredentials> {
    const store = await readStore(this.storePath);
    const record = Object.hasOwn(store.sources, sourceId) ? store.sources[sourceId] : undefined;
    if (record === undefined) {
      const migrationError = this.pendingMigrationErrors.get(sourceId);
      if (migrationError !== undefined) throw migrationError;
      return { accessToken: null, refreshToken: null };
    }
    this.pendingMigrationErrors.delete(sourceId);
    this.assertEncryptionAvailable();
    let decrypted: string;
    try {
      decrypted = this.encryption.decryptString(Buffer.from(record.encryptedValue, "base64"));
    } catch (error) {
      throw new ErrorSourceCredentialsDecryptError(
        `Saved tokens for this data source could not be decrypted. ${RECONNECT_HINT}`,
        { cause: error },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(decrypted);
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed)) {
      throw new ErrorSourceCredentialsDecryptError(
        `Saved tokens for this data source are unreadable. ${RECONNECT_HINT}`,
      );
    }
    return {
      accessToken: normalizeToken(parsed.accessToken),
      refreshToken: normalizeToken(parsed.refreshToken),
    };
  }

  async set(sourceId: string, credentials: ErrorSourceCredentials): Promise<void> {
    const accessToken = normalizeToken(credentials.accessToken);
    const refreshToken = normalizeToken(credentials.refreshToken);
    if (accessToken === null && refreshToken === null) {
      await this.clear(sourceId);
      return;
    }
    this.assertEncryptionAvailable();
    let encryptedValue: string;
    try {
      encryptedValue = this.encryption.encryptString(JSON.stringify({ accessToken, refreshToken })).toString("base64");
    } catch (error) {
      throw new ErrorSourceCredentialsKeychainError(
        "Encrypted credential storage could not encrypt the tokens. Unlock your system keychain and try again.",
        { cause: error },
      );
    }
    await this.withSerializedWrite(async () => {
      const store = await readStoreForWrite(this.storePath);
      store.sources[sourceId] = { encryptedValue };
      await writeStore(this.storePath, store, this.renameFile);
    });
    this.pendingMigrationErrors.delete(sourceId);
  }

  async clear(sourceId: string): Promise<void> {
    await this.withSerializedWrite(async () => {
      const store = await readStoreForWrite(this.storePath);
      if (!Object.hasOwn(store.sources, sourceId)) return;
      store.sources = removeCredential(store.sources, sourceId);
      await writeStore(this.storePath, store, this.renameFile);
    });
    this.pendingMigrationErrors.delete(sourceId);
  }
}

/** The part of the desktop database that legacy error-source token migration reads and writes. */
export interface LegacyErrorSourceCredentialsDatabase {
  errorSource: Pick<DbClient["errorSource"], "findMany" | "update">
}

/** The credentials store that legacy migration writes to, optionally told which rows failed to move. */
type LegacyErrorSourceCredentialsTarget = ErrorSourceCredentialsStoreContract & {
  recordMigrationFailure?: (sourceId: string, error: Error) => void
};

function nonEmptyToken(value: SqliteCellValue | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

type LegacyTokenRow = { id: string; accessToken: string | null; refreshToken: string | null };

function collectLegacyRows(rows: DbRow[]): LegacyTokenRow[] {
  const legacyRows: LegacyTokenRow[] = [];
  for (const row of rows) {
    const id = row.id;
    const accessToken = nonEmptyToken(row.accessTokenRef);
    const refreshToken = nonEmptyToken(row.refreshTokenRef);
    if (typeof id !== "string" || (accessToken === null && refreshToken === null)) continue;
    legacyRows.push({ id, accessToken, refreshToken });
  }
  return legacyRows;
}

async function migrateLegacyRow(
  db: LegacyErrorSourceCredentialsDatabase,
  credentialsStore: LegacyErrorSourceCredentialsTarget,
  { id, accessToken, refreshToken }: LegacyTokenRow,
): Promise<void> {
  const existing = await credentialsStore.get(id);
  if (existing.accessToken === null || existing.refreshToken === null) {
    await credentialsStore.set(id, {
      accessToken: existing.accessToken ?? accessToken,
      refreshToken: existing.refreshToken ?? refreshToken,
    });
  }
  await db.errorSource.update({ where: { id }, data: { accessTokenRef: null, refreshTokenRef: null } });
}

/**
 * Moves plaintext error-source tokens from SQLite into the encrypted store, and clears a row only after its
 * tokens are stored encrypted. A row that fails stays intact and is reported through `onRowError`. A keychain
 * failure stops the migration so a locked keychain is not prompted once per row.
 */
export async function migrateLegacySqliteErrorSourceCredentials(
  db: LegacyErrorSourceCredentialsDatabase,
  credentialsStore: LegacyErrorSourceCredentialsTarget,
  options: { onRowError?: (error: unknown, sourceId: string) => void } = {},
): Promise<void> {
  const rows = await db.errorSource.findMany({
    where: { OR: [{ accessTokenRef: { not: null } }, { refreshTokenRef: { not: null } }] },
    select: { id: true, accessTokenRef: true, refreshTokenRef: true },
  });
  const legacyRows = collectLegacyRows(rows);

  for (const [index, legacyRow] of legacyRows.entries()) {
    try {
      await migrateLegacyRow(db, credentialsStore, legacyRow);
    } catch (error) {
      const failure = toError(error);
      const isKeychainFailure = failure instanceof ErrorSourceCredentialsKeychainError;
      const affectedRows = isKeychainFailure ? legacyRows.slice(index) : [legacyRow];
      for (const affected of affectedRows) {
        credentialsStore.recordMigrationFailure?.(affected.id, failure);
      }
      options.onRowError?.(failure, legacyRow.id);
      if (isKeychainFailure) return;
    }
  }
}
