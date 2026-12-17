import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DbRow, UpdateArgs } from "@bitsentry-ce/core/features/desktop/desktop-database-client";
import {
  ErrorSourceCredentialsDecryptError,
  ErrorSourceCredentialsKeychainError,
  ErrorSourceCredentialsReadError,
  ErrorSourceCredentialsStore,
  migrateLegacySqliteErrorSourceCredentials,
  type ErrorSourceCredentialEncryption,
  type LegacyErrorSourceCredentialsDatabase,
} from "../main/platform/app/electron/error-source-credentials-store";

const encryption: ErrorSourceCredentialEncryption = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value, "utf8"),
  decryptString: (value: Buffer) => value.toString("utf8"),
};

const temporaryDirectories: string[] = [];
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "bitsentry-error-source-"));
  temporaryDirectories.push(directory);
  return directory;
}

function legacyDatabase(rows: DbRow[]): LegacyErrorSourceCredentialsDatabase {
  return {
    errorSource: {
      findMany: async () => rows.map((row) => ({ ...row })),
      update: async (args: UpdateArgs) => {
        const row = rows.find((candidate) => candidate.id === args.where.id);
        if (row === undefined) throw new Error("Unknown error source.");
        Object.assign(row, args.data);
        return { ...row };
      },
    },
  };
}

afterEach(async () => {
  if (platformDescriptor !== undefined) Object.defineProperty(process, "platform", platformDescriptor);
  await Promise.all(temporaryDirectories.splice(0).map(async (directory) => {
    await rm(directory, { recursive: true, force: true });
  }));
});

describe("ErrorSourceCredentialsStore", () => {
  it("serializes concurrent credential writes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bitsentry-error-source-"));
    temporaryDirectories.push(directory);
    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption);

    await Promise.all([
      credentialsStore.set("source-1", {
        accessToken: "access-1",
        refreshToken: null,
      }),
      credentialsStore.set("source-2", {
        accessToken: "access-2",
        refreshToken: null,
      }),
    ]);

    await expect(credentialsStore.get("source-1")).resolves.toEqual({
      accessToken: "access-1",
      refreshToken: null,
    });
    await expect(credentialsStore.get("source-2")).resolves.toEqual({
      accessToken: "access-2",
      refreshToken: null,
    });
  });

  it("maps only ENOENT to an empty store and rethrows corrupt or non-ENOENT read errors", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bitsentry-error-source-"));
    temporaryDirectories.push(directory);
    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption);

    await expect(credentialsStore.get("missing-source")).resolves.toEqual({
      accessToken: null,
      refreshToken: null,
    });

    const authDir = path.join(directory, "auth");
    await mkdir(authDir, { recursive: true });
    await writeFile(path.join(authDir, "error-sources.json"), "{corrupt json", "utf8");

    await expect(credentialsStore.get("missing-source")).rejects.toBeInstanceOf(
      ErrorSourceCredentialsReadError,
    );
  });

  it("surfaces keychain unavailability and decryption failures distinctly", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bitsentry-error-source-"));
    temporaryDirectories.push(directory);
    const writableStore = new ErrorSourceCredentialsStore(directory, encryption);
    await writableStore.set("source-1", { accessToken: "secret", refreshToken: null });

    const unavailableKeychainStore = new ErrorSourceCredentialsStore(directory, {
      ...encryption,
      isEncryptionAvailable: () => false,
    });
    await expect(unavailableKeychainStore.get("source-1")).rejects.toBeInstanceOf(
      ErrorSourceCredentialsKeychainError,
    );

    const badDecryptStore = new ErrorSourceCredentialsStore(directory, {
      ...encryption,
      decryptString: () => {
        throw new Error("bad mac");
      },
    });
    await expect(badDecryptStore.get("source-1")).rejects.toBeInstanceOf(
      ErrorSourceCredentialsDecryptError,
    );
  });

  it("cleans up temporary files when rename fails", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bitsentry-error-source-"));
    temporaryDirectories.push(directory);
    const authDir = path.join(directory, "auth");
    // Place a directory at error-sources.json so readStore fails with EISDIR or rename fails with EISDIR.
    await mkdir(path.join(authDir, "error-sources.json"), { recursive: true });

    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption);
    await expect(
      credentialsStore.set("source-1", { accessToken: "secret", refreshToken: null }),
    ).rejects.toThrow();

    const entries = await readdir(authDir);
    expect(entries.filter((entry) => entry.includes(".tmp-"))).toEqual([]);
  });

  it("quarantines a corrupt JSON store on set so the user can recover", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bitsentry-error-source-"));
    temporaryDirectories.push(directory);
    const authDir = path.join(directory, "auth");
    await mkdir(authDir, { recursive: true });
    await writeFile(path.join(authDir, "error-sources.json"), "{corrupt-json", "utf8");

    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption);
    await credentialsStore.set("source-1", { accessToken: "recovered-token", refreshToken: null });
    expect(await credentialsStore.get("source-1")).toEqual({
      accessToken: "recovered-token",
      refreshToken: null,
    });

    const entries = await readdir(authDir);
    expect(entries.some((entry) => entry.startsWith("error-sources.json.corrupt-"))).toBe(true);
  });

  it("refuses the Linux basic_text backend so tokens never sit under a hardcoded key", async () => {
    const directory = await createTemporaryDirectory();
    Object.defineProperty(process, "platform", { value: "linux" });
    const credentialsStore = new ErrorSourceCredentialsStore(directory, {
      ...encryption,
      getSelectedStorageBackend: () => "basic_text",
    });

    await expect(
      credentialsStore.set("source-1", { accessToken: "secret", refreshToken: null }),
    ).rejects.toBeInstanceOf(ErrorSourceCredentialsKeychainError);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it.runIf(process.platform !== "win32")("keeps the auth folder private and the store owner-only", async () => {
    const directory = await createTemporaryDirectory();
    const authDir = path.join(directory, "auth");
    await mkdir(authDir, { mode: 0o755 });

    await new ErrorSourceCredentialsStore(directory, encryption).set("source-1", { accessToken: "secret", refreshToken: null });

    expect((await stat(authDir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(authDir, "error-sources.json"))).mode & 0o777).toBe(0o600);
  });
});

describe("migrateLegacySqliteErrorSourceCredentials", () => {
  it("moves plaintext SQLite tokens into the encrypted store and clears them", async () => {
    const directory = await createTemporaryDirectory();
    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption);
    const rows: DbRow[] = [
      { id: "source-1", accessTokenRef: "access-1", refreshTokenRef: "refresh-1" },
      { id: "source-2", accessTokenRef: null, refreshTokenRef: null },
    ];

    await migrateLegacySqliteErrorSourceCredentials(legacyDatabase(rows), credentialsStore);

    await expect(credentialsStore.get("source-1")).resolves.toEqual({ accessToken: "access-1", refreshToken: "refresh-1" });
    expect(rows).toEqual([
      { id: "source-1", accessTokenRef: null, refreshTokenRef: null },
      { id: "source-2", accessTokenRef: null, refreshTokenRef: null },
    ]);
  });

  it("keeps tokens already in the encrypted store and is safe to run again", async () => {
    const directory = await createTemporaryDirectory();
    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption);
    await credentialsStore.set("source-1", { accessToken: "encrypted-access", refreshToken: null });
    const rows: DbRow[] = [{ id: "source-1", accessTokenRef: "stale-access", refreshTokenRef: null }];
    const db = legacyDatabase(rows);

    await migrateLegacySqliteErrorSourceCredentials(db, credentialsStore);
    await migrateLegacySqliteErrorSourceCredentials(db, credentialsStore);

    await expect(credentialsStore.get("source-1")).resolves.toEqual({ accessToken: "encrypted-access", refreshToken: null });
    expect(rows).toEqual([{ id: "source-1", accessTokenRef: null, refreshTokenRef: null }]);
  });

  it("leaves the SQLite row intact and reports it when encryption fails", async () => {
    const directory = await createTemporaryDirectory();
    const credentialsStore = new ErrorSourceCredentialsStore(directory, {
      ...encryption,
      encryptString: () => {
        throw new Error("keychain locked");
      },
    });
    const rows: DbRow[] = [{ id: "source-1", accessTokenRef: "access-1", refreshTokenRef: null }];
    const onRowError = vi.fn();

    await migrateLegacySqliteErrorSourceCredentials(legacyDatabase(rows), credentialsStore, { onRowError });

    expect(rows).toEqual([{ id: "source-1", accessTokenRef: "access-1", refreshTokenRef: null }]);
    expect(onRowError).toHaveBeenCalledWith(expect.any(Error), "source-1");
  });
});
