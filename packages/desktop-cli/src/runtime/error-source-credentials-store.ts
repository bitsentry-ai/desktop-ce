import { readFile, rename } from "fs/promises";
import { writePrivateJsonFile } from "./write-private-json-file.js";
import path from "path";

import {
  type ErrorSourceCredentials,
  type ErrorSourceCredentialsStore as ErrorSourceCredentialsStoreContract,
} from "@bitsentry-ce/core/features/error-sources";
import { safeJsonParse } from "@bitsentry-ce/core/shared/values";
import type { DbClient, DbRow, SqliteCellValue } from "@bitsentry-ce/core/features/desktop/desktop-database-client";
import { isRecord } from "@bitsentry-ce/core/shared/values";

type StoredCredential = { encryptedValue: string };
type CredentialsFile = { version: 1; sources: Record<string, StoredCredential> };

const STORE_DISPLAY_PATH = "auth/error-sources.json";
const RECONNECT_HINT = "Reconnect the data source to save new tokens.";

function readErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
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
  private lastWrite: Promise<void> = Promise.resolve();
  private nextWrite: Promise<void> | undefined;
  private waitingChanges = new Map<string, StoredCredential | undefined>();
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

  /** Changes that arrive before the next write starts share that write and its slow disk syncs. */
  private change(sourceId: string, credential: StoredCredential | undefined): Promise<void> {
    this.waitingChanges.set(sourceId, credential);
    this.nextWrite ??= this.lastWrite.then(() => this.writeWaitingChanges());
    this.lastWrite = this.nextWrite.catch(() => undefined);
    return this.nextWrite;
  }

  private async writeWaitingChanges(): Promise<void> {
    const changes = this.waitingChanges;
    this.waitingChanges = new Map();
    this.nextWrite = undefined;
    const store = await readStoreForWrite(this.storePath);
    const sources = new Map(Object.entries(store.sources));
    let changed = false;
    for (const [sourceId, credential] of changes) {
      if (credential === undefined) {
        changed = sources.delete(sourceId) || changed;
      } else {
        sources.set(sourceId, credential);
        changed = true;
      }
    }
    if (!changed) return;
    store.sources = Object.fromEntries(sources);
    await writePrivateJsonFile(this.storePath, store, this.renameFile);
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
    const credentials: ErrorSourceCredentials = {
      accessToken: normalizeToken(parsed.accessToken),
      refreshToken: normalizeToken(parsed.refreshToken),
    };
    const clientSecret = normalizeToken(parsed.clientSecret);
    if (clientSecret !== null) credentials.clientSecret = clientSecret;
    return credentials;
  }

  async set(sourceId: string, credentials: ErrorSourceCredentials): Promise<void> {
    const accessToken = normalizeToken(credentials.accessToken);
    const refreshToken = normalizeToken(credentials.refreshToken);
    const clientSecret = normalizeToken(credentials.clientSecret) ?? undefined;
    if (accessToken === null && refreshToken === null && clientSecret === undefined) {
      await this.clear(sourceId);
      return;
    }
    this.assertEncryptionAvailable();
    let encryptedValue: string;
    try {
      encryptedValue = this.encryption.encryptString(JSON.stringify({ accessToken, refreshToken, clientSecret })).toString("base64");
    } catch (error) {
      throw new ErrorSourceCredentialsKeychainError(
        "Encrypted credential storage could not encrypt the tokens. Unlock your system keychain and try again.",
        { cause: error },
      );
    }
    await this.change(sourceId, { encryptedValue });
    this.pendingMigrationErrors.delete(sourceId);
  }

  async clear(sourceId: string): Promise<void> {
    await this.change(sourceId, undefined);
    this.pendingMigrationErrors.delete(sourceId);
  }
}

/** The part of the desktop database that legacy error-source token migration reads and writes. */
export interface LegacyErrorSourceCredentialsDatabase {
  errorSource: Pick<DbClient["errorSource"], "findMany" | "update">
  eraseMovedSourceSecrets?: DbClient["eraseMovedSourceSecrets"]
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

type LegacyTokenRow = {
  id: string;
  accessToken: string | null;
  refreshToken: string | null;
  clientSecret: string | null;
  /** The configuration without the client secret, set only when the row had one. */
  configuration?: string;
};

function readLegacyClientSecret(value: SqliteCellValue | undefined): Pick<LegacyTokenRow, "clientSecret" | "configuration"> {
  const configuration = safeJsonParse<unknown>(typeof value === "string" ? value : null, null);
  if (!isRecord(configuration) || !Object.hasOwn(configuration, "oauthClientSecret")) return { clientSecret: null };
  const { oauthClientSecret, ...rest } = configuration;
  return { clientSecret: normalizeToken(oauthClientSecret), configuration: JSON.stringify(rest) };
}

function collectLegacyRows(rows: DbRow[]): LegacyTokenRow[] {
  const legacyRows: LegacyTokenRow[] = [];
  for (const row of rows) {
    const id = row.id;
    const accessToken = nonEmptyToken(row.accessTokenRef);
    const refreshToken = nonEmptyToken(row.refreshTokenRef);
    const { clientSecret, configuration } = readLegacyClientSecret(row.configuration);
    if (typeof id !== "string" || (accessToken === null && refreshToken === null && configuration === undefined)) continue;
    legacyRows.push({ id, accessToken, refreshToken, clientSecret, configuration });
  }
  return legacyRows;
}

async function migrateLegacyRow(
  db: LegacyErrorSourceCredentialsDatabase,
  credentialsStore: LegacyErrorSourceCredentialsTarget,
  { id, accessToken, refreshToken, clientSecret, configuration }: LegacyTokenRow,
): Promise<void> {
  const existing = await credentialsStore.get(id);
  const existingSecret = existing.clientSecret ?? null;
  if (existing.accessToken === null || existing.refreshToken === null || existingSecret === null) {
    await credentialsStore.set(id, {
      accessToken: existing.accessToken ?? accessToken,
      refreshToken: existing.refreshToken ?? refreshToken,
      clientSecret: existingSecret ?? clientSecret,
    });
  }
  const data: DbRow = { accessTokenRef: null, refreshTokenRef: null };
  if (configuration !== undefined) data.configuration = configuration;
  await db.errorSource.update({ where: { id }, data });
}

/**
 * Moves plaintext error-source tokens and OAuth client secrets from SQLite into the encrypted store, and clears a
 * row only after they are stored encrypted. A row that fails stays intact and is reported through `onRowError`. A keychain
 * failure stops the migration so a locked keychain is not prompted once per row.
 */
export async function migrateLegacySqliteErrorSourceCredentials(
  db: LegacyErrorSourceCredentialsDatabase,
  credentialsStore: LegacyErrorSourceCredentialsTarget,
  options: { onRowError?: (error: unknown, sourceId: string) => void } = {},
): Promise<void> {
  const rows = await db.errorSource.findMany({
    select: { id: true, accessTokenRef: true, refreshTokenRef: true, configuration: true },
  });
  const legacyRows = collectLegacyRows(rows);
  let failed = false;

  for (const [index, legacyRow] of legacyRows.entries()) {
    try {
      await migrateLegacyRow(db, credentialsStore, legacyRow);
    } catch (error) {
      failed = true;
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
  if (!failed) await db.eraseMovedSourceSecrets?.();
}
