import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import path from "path";

import {
  type ErrorSourceCredentials,
  type ErrorSourceCredentialsStore as ErrorSourceCredentialsStoreContract,
} from "@bitsentry-ce/core/features/error-sources";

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

async function readStore(storePath: string): Promise<CredentialsFile> {
  try {
    const parsed = JSON.parse(await readFile(storePath, "utf8")) as Partial<CredentialsFile>;
    return { version: 1, sources: parsed.sources ?? {} };
  } catch {
    return emptyStore();
  }
}

async function writeStore(storePath: string, data: CredentialsFile): Promise<void> {
  await mkdir(path.dirname(storePath), { recursive: true });
  const temporaryPath = `${storePath}.tmp-${String(process.pid)}-${String(Date.now())}`;
  await writeFile(temporaryPath, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
  try {
    await rename(temporaryPath, storePath);
  } catch (error) {
    if (process.platform !== "win32") throw error;
    await rm(storePath, { force: true });
    await rename(temporaryPath, storePath);
  }
}

export interface ErrorSourceCredentialEncryption {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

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
      throw new Error("Error-source credential encryption is unavailable on this device.");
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
    const record = (await readStore(this.storePath)).sources[sourceId];
    if (record === undefined) return { accessToken: null, refreshToken: null };
    try {
      this.assertEncryptionAvailable();
      const parsed = JSON.parse(this.encryption.decryptString(Buffer.from(record.encryptedValue, "base64"))) as Partial<ErrorSourceCredentials>;
      return {
        accessToken: typeof parsed.accessToken === "string" && parsed.accessToken.trim().length > 0 ? parsed.accessToken : null,
        refreshToken: typeof parsed.refreshToken === "string" && parsed.refreshToken.trim().length > 0 ? parsed.refreshToken : null,
      };
    } catch {
      return { accessToken: null, refreshToken: null };
    }
  }

  async set(sourceId: string, credentials: ErrorSourceCredentials): Promise<void> {
    this.assertEncryptionAvailable();
    await this.withSerializedWrite(async () => {
      const store = await readStore(this.storePath);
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
      const store = await readStore(this.storePath);
      if (store.sources[sourceId] === undefined) return;
      store.sources = removeCredential(store.sources, sourceId);
      await writeStore(this.storePath, store);
    });
  }
}
