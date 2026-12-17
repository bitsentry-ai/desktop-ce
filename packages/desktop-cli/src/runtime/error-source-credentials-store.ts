import { chmod, mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import path from "path";

import {
  type ErrorSourceCredentials,
  type ErrorSourceCredentialsStore as ErrorSourceCredentialsStoreContract,
} from "@bitsentry-ce/core/features/error-sources";
import type { DbClient, SqliteCellValue } from "@bitsentry-ce/core/features/desktop/desktop-database-client";

type StoredCredential = { encryptedValue: string };
type CredentialsFile = { version: 1; sources: Record<string, StoredCredential> };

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

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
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

async function readStore(storePath: string): Promise<CredentialsFile> {
  let raw: string;
  try {
    raw = await readFile(storePath, "utf8");
  } catch (error) {
    if (isEnoentError(error)) {
      return emptyStore();
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new ErrorSourceCredentialsReadError(
      `Failed to read error-source credentials store: ${detail}`,
      { cause: error },
    );
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Expected credentials store root to be an object.");
    }
    const sources = (parsed as Partial<CredentialsFile>).sources;
    if (sources !== undefined && (typeof sources !== "object" || sources === null || Array.isArray(sources))) {
      throw new Error("Expected credentials store sources to be an object.");
    }
    return { version: 1, sources: sources ?? {} };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ErrorSourceCredentialsReadError(
      `Failed to parse error-source credentials store: ${detail}`,
      { cause: error, corrupt: true },
    );
  }
}

async function writeStore(storePath: string, data: CredentialsFile): Promise<void> {
  const directory = path.dirname(storePath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(directory, 0o700);
  const temporaryPath = `${storePath}.tmp-${String(process.pid)}-${String(Date.now())}`;
  try {
    await writeFile(temporaryPath, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") await chmod(temporaryPath, 0o600);
    try {
      await rename(temporaryPath, storePath);
    } catch (error) {
      if (process.platform !== "win32") throw error;
      await rm(storePath, { force: true });
      await rename(temporaryPath, storePath);
    }
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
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

  constructor(
    userDataPath: string,
    private readonly encryption: ErrorSourceCredentialEncryption,
  ) {
    this.storePath = path.join(userDataPath, "auth", "error-sources.json");
  }

  private assertEncryptionAvailable(): void {
    if (!this.encryption.isEncryptionAvailable()) {
      throw new ErrorSourceCredentialsKeychainError(
        "Error-source credential encryption is unavailable on this device.",
      );
    }
    if (process.platform === "linux" && this.encryption.getSelectedStorageBackend?.() === "basic_text") {
      throw new ErrorSourceCredentialsKeychainError(
        "Error-source credentials need a persistent Secret Service keyring on Linux, but only the basic_text backend is available. Install and unlock GNOME Keyring or KWallet, then restart BitSentry.",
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
    if (!Object.hasOwn(store.sources, sourceId)) return { accessToken: null, refreshToken: null };
    const record = store.sources[sourceId];
    if (record === undefined) return { accessToken: null, refreshToken: null };
    this.assertEncryptionAvailable();
    try {
      const decrypted = this.encryption.decryptString(Buffer.from(record.encryptedValue, "base64"));
      const parsed = JSON.parse(decrypted) as Partial<ErrorSourceCredentials>;
      return {
        accessToken: typeof parsed.accessToken === "string" && parsed.accessToken.trim().length > 0 ? parsed.accessToken : null,
        refreshToken: typeof parsed.refreshToken === "string" && parsed.refreshToken.trim().length > 0 ? parsed.refreshToken : null,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ErrorSourceCredentialsDecryptError(
        `Failed to decrypt error-source credentials for "${sourceId}": ${detail}`,
        { cause: error },
      );
    }
  }

  async set(sourceId: string, credentials: ErrorSourceCredentials): Promise<void> {
    this.assertEncryptionAvailable();
    await this.withSerializedWrite(async () => {
      const store = await readStoreForWrite(this.storePath);
      if (credentials.accessToken === null && credentials.refreshToken === null) {
        store.sources = removeCredential(store.sources, sourceId);
      } else {
        store.sources[sourceId] = {
          encryptedValue: this.encryption.encryptString(JSON.stringify(credentials)).toString("base64"),
        };
      }
      await writeStore(this.storePath, store);
    });
  }

  async clear(sourceId: string): Promise<void> {
    await this.withSerializedWrite(async () => {
      const store = await readStoreForWrite(this.storePath);
      if (!Object.hasOwn(store.sources, sourceId)) return;
      store.sources = removeCredential(store.sources, sourceId);
      await writeStore(this.storePath, store);
    });
  }
}

/** The part of the desktop database that legacy error-source token migration reads and writes. */
export interface LegacyErrorSourceCredentialsDatabase {
  errorSource: Pick<DbClient["errorSource"], "findMany" | "update">
}

function nonEmptyToken(value: SqliteCellValue | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Moves plaintext error-source tokens from SQLite into the encrypted store, and clears a row only after its
 * tokens are stored encrypted. A row that fails stays intact and is reported through `onRowError`.
 */
export async function migrateLegacySqliteErrorSourceCredentials(
  db: LegacyErrorSourceCredentialsDatabase,
  credentialsStore: ErrorSourceCredentialsStoreContract,
  options: { onRowError?: (error: unknown, sourceId: string) => void } = {},
): Promise<void> {
  const rows = await db.errorSource.findMany();
  for (const row of rows) {
    const id = row.id;
    const accessToken = nonEmptyToken(row.accessTokenRef);
    const refreshToken = nonEmptyToken(row.refreshTokenRef);
    if (typeof id !== "string" || (accessToken === null && refreshToken === null)) continue;
    try {
      const existing = await credentialsStore.get(id);
      if (existing.accessToken === null && existing.refreshToken === null) {
        await credentialsStore.set(id, { accessToken, refreshToken });
      }
      await db.errorSource.update({ where: { id }, data: { accessTokenRef: null, refreshTokenRef: null } });
    } catch (error) {
      options.onRowError?.(error, id);
    }
  }
}
