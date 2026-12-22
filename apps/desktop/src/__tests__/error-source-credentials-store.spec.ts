import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "fs/promises";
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
  it("keeps every credential and writes the file once when saves run at the same time", async () => {
    const directory = await createTemporaryDirectory();
    const renameFile = vi.fn(rename);
    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption, renameFile);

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
    expect(renameFile).toHaveBeenCalledTimes(1);
  });

  it("reports a save only after its file is in place, also for a save that arrives during a write", async () => {
    const directory = await createTemporaryDirectory();
    let finishWrite = (): void => undefined;
    const diskIsDone = new Promise<void>((resolve) => { finishWrite = resolve; });
    const renameFile = vi.fn<typeof rename>(async (from, to) => {
      await diskIsDone;
      await rename(from, to);
    });
    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption, renameFile);
    const reported: string[] = [];
    const save = async (id: string): Promise<void> => {
      await credentialsStore.set(id, { accessToken: `access-${id}`, refreshToken: null });
      reported.push(id);
    };

    const first = save("first");
    await vi.waitFor(() => { expect(renameFile).toHaveBeenCalledTimes(1); });
    const second = save("second");
    expect(reported).toEqual([]);
    finishWrite();
    await Promise.all([first, second]);

    const reopened = new ErrorSourceCredentialsStore(directory, encryption);
    await expect(reopened.get("first")).resolves.toMatchObject({ accessToken: "access-first" });
    await expect(reopened.get("second")).resolves.toMatchObject({ accessToken: "access-second" });
  });

  it("tells every caller when their shared write fails, and saves again afterwards", async () => {
    const directory = await createTemporaryDirectory();
    const renameFile = vi.fn(rename).mockRejectedValueOnce(new Error("disk full"));
    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption, renameFile);
    const save = (id: string) => credentialsStore.set(id, { accessToken: "access", refreshToken: null });

    const results = await Promise.allSettled([save("source-1"), save("source-2")]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);

    await save("source-2");
    await expect(credentialsStore.get("source-2")).resolves.toMatchObject({ accessToken: "access" });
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
    await new ErrorSourceCredentialsStore(directory, encryption).set("source-1", { accessToken: "secret", refreshToken: null });
    const storeBefore = await readFile(path.join(directory, "auth", "error-sources.json"), "utf8");
    Object.defineProperty(process, "platform", { value: "linux" });
    const basicTextBackends: ErrorSourceCredentialEncryption[] = [
      { ...encryption, getSelectedStorageBackend: () => "basic_text" },
      { ...encryption, isEncryptionAvailable: () => false, getSelectedStorageBackend: () => "basic_text" },
    ];

    for (const backend of basicTextBackends) {
      const credentialsStore = new ErrorSourceCredentialsStore(directory, backend);
      await expect(
        credentialsStore.set("source-2", { accessToken: "secret", refreshToken: null }),
      ).rejects.toThrow("requires a system keyring on Linux");
      await expect(credentialsStore.get("source-1")).rejects.toThrow("requires a system keyring on Linux");
      await expect(credentialsStore.get("source-1")).rejects.toBeInstanceOf(ErrorSourceCredentialsKeychainError);
    }
    await expect(readFile(path.join(directory, "auth", "error-sources.json"), "utf8")).resolves.toBe(storeBefore);
  });

  it("clears a source with only blank tokens without touching encryption", async () => {
    const directory = await createTemporaryDirectory();
    await new ErrorSourceCredentialsStore(directory, encryption).set("source-1", { accessToken: "secret", refreshToken: null });
    const encryptString = vi.fn(() => {
      throw new Error("encryption must not run");
    });
    const credentialsStore = new ErrorSourceCredentialsStore(directory, {
      ...encryption,
      isEncryptionAvailable: () => false,
      encryptString,
    });

    await credentialsStore.set("source-1", { accessToken: null, refreshToken: "   " });
    await credentialsStore.set("source-2", { accessToken: "  ", refreshToken: null });

    expect(encryptString).not.toHaveBeenCalled();
    await expect(credentialsStore.get("source-1")).resolves.toEqual({ accessToken: null, refreshToken: null });
    await expect(readdir(path.join(directory, "auth"))).resolves.toEqual(["error-sources.json"]);
  });

  it("does not move the store aside when encryption fails", async () => {
    const directory = await createTemporaryDirectory();
    const authDir = path.join(directory, "auth");
    await mkdir(authDir, { recursive: true });
    await writeFile(path.join(authDir, "error-sources.json"), "{corrupt-json", "utf8");
    const credentialsStore = new ErrorSourceCredentialsStore(directory, {
      ...encryption,
      encryptString: () => {
        throw new Error("keychain locked");
      },
    });

    await expect(
      credentialsStore.set("source-1", { accessToken: "secret", refreshToken: null }),
    ).rejects.toBeInstanceOf(ErrorSourceCredentialsKeychainError);
    await expect(readdir(authDir)).resolves.toEqual(["error-sources.json"]);
  });

  it("does not echo decrypted bytes or the store path in errors", async () => {
    const directory = await createTemporaryDirectory();
    await new ErrorSourceCredentialsStore(directory, encryption).set("source-1", { accessToken: "secret", refreshToken: null });
    const credentialsStore = new ErrorSourceCredentialsStore(directory, {
      ...encryption,
      decryptString: () => "not-json secret-payload",
    });

    const failure = await credentialsStore.get("source-1").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ErrorSourceCredentialsDecryptError);
    expect(String(failure)).toContain("Reconnect the data source to save new tokens.");
    expect(String(failure)).not.toContain("secret-payload");

    await writeFile(path.join(directory, "auth", "error-sources.json"), "{corrupt", "utf8");
    const readFailure = await credentialsStore.get("source-1").catch((error: unknown) => error);
    expect(readFailure).toBeInstanceOf(ErrorSourceCredentialsReadError);
    expect(String(readFailure)).toContain("auth/error-sources.json");
    expect(String(readFailure)).not.toContain(directory);
  });

  it("skips one damaged entry and keeps every other saved source", async () => {
    const directory = await createTemporaryDirectory();
    const authDir = path.join(directory, "auth");
    await mkdir(authDir, { recursive: true });
    const keptValue = Buffer.from(JSON.stringify({ accessToken: "kept", refreshToken: null }), "utf8").toString("base64");
    await writeFile(path.join(authDir, "error-sources.json"), JSON.stringify({
      version: 1,
      sources: { "source-1": { encryptedValue: keptValue }, damaged: { encryptedValue: 42 }, empty: "nope" },
    }), "utf8");

    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption);
    await expect(credentialsStore.get("damaged")).resolves.toEqual({ accessToken: null, refreshToken: null });
    await credentialsStore.set("source-2", { accessToken: "added", refreshToken: null });

    await expect(credentialsStore.get("source-1")).resolves.toEqual({ accessToken: "kept", refreshToken: null });
    await expect(credentialsStore.get("source-2")).resolves.toEqual({ accessToken: "added", refreshToken: null });
    await expect(readdir(authDir)).resolves.toEqual(["error-sources.json"]);
  });

  it("keeps the saved store and removes the temporary file when the final rename fails", async () => {
    const directory = await createTemporaryDirectory();
    await new ErrorSourceCredentialsStore(directory, encryption).set("source-1", { accessToken: "original", refreshToken: null });
    const authDir = path.join(directory, "auth");
    const storeBefore = await readFile(path.join(authDir, "error-sources.json"), "utf8");
    const failingRename: typeof rename = async () => {
      throw Object.assign(new Error("EPERM: file is locked"), { code: "EPERM" });
    };
    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption, failingRename);

    await expect(
      credentialsStore.set("source-2", { accessToken: "new", refreshToken: null }),
    ).rejects.toThrow("file is locked");

    await expect(readdir(authDir)).resolves.toEqual(["error-sources.json"]);
    await expect(readFile(path.join(authDir, "error-sources.json"), "utf8")).resolves.toBe(storeBefore);
    await expect(credentialsStore.get("source-1")).resolves.toEqual({ accessToken: "original", refreshToken: null });
  });

  it.runIf(process.platform !== "win32")("keeps the auth folder private and the store owner-only", async () => {
    const directory = await createTemporaryDirectory();
    const authDir = path.join(directory, "auth");
    await mkdir(authDir, { mode: 0o755 });
    await chmod(authDir, 0o755);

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

  it("merges a refresh token found only in SQLite with an access token already stored", async () => {
    const directory = await createTemporaryDirectory();
    const credentialsStore = new ErrorSourceCredentialsStore(directory, encryption);
    await credentialsStore.set("source-1", { accessToken: "stored-access", refreshToken: null });
    const rows: DbRow[] = [{ id: "source-1", accessTokenRef: "stale-access", refreshTokenRef: "legacy-refresh" }];

    await migrateLegacySqliteErrorSourceCredentials(legacyDatabase(rows), credentialsStore);

    await expect(credentialsStore.get("source-1")).resolves.toEqual({ accessToken: "stored-access", refreshToken: "legacy-refresh" });
    expect(rows).toEqual([{ id: "source-1", accessTokenRef: null, refreshTokenRef: null }]);
  });

  it("stops at the first keychain failure and reports it for every unmigrated source", async () => {
    const directory = await createTemporaryDirectory();
    const encryptString = vi.fn((): Buffer => {
      throw new Error("keychain locked");
    });
    const credentialsStore = new ErrorSourceCredentialsStore(directory, { ...encryption, encryptString });
    const rows: DbRow[] = [
      { id: "source-1", accessTokenRef: "access-1", refreshTokenRef: null },
      { id: "source-2", accessTokenRef: null, refreshTokenRef: "refresh-2" },
    ];
    const onRowError = vi.fn();

    await migrateLegacySqliteErrorSourceCredentials(legacyDatabase(rows), credentialsStore, { onRowError });

    expect(encryptString).toHaveBeenCalledTimes(1);
    expect(onRowError).toHaveBeenCalledTimes(1);
    expect(onRowError).toHaveBeenCalledWith(expect.any(ErrorSourceCredentialsKeychainError), "source-1");
    await expect(credentialsStore.get("source-1")).rejects.toBeInstanceOf(ErrorSourceCredentialsKeychainError);
    await expect(credentialsStore.get("source-2")).rejects.toBeInstanceOf(ErrorSourceCredentialsKeychainError);
    expect(rows).toEqual([
      { id: "source-1", accessTokenRef: "access-1", refreshTokenRef: null },
      { id: "source-2", accessTokenRef: null, refreshTokenRef: "refresh-2" },
    ]);
  });

  it("keeps a row whose stored tokens cannot be decrypted and still migrates the rest", async () => {
    const directory = await createTemporaryDirectory();
    await new ErrorSourceCredentialsStore(directory, encryption).set("source-1", { accessToken: "stored", refreshToken: null });
    const credentialsStore = new ErrorSourceCredentialsStore(directory, {
      ...encryption,
      decryptString: (value: Buffer) => {
        const decoded = value.toString("utf8");
        if (decoded.includes("stored")) throw new Error("bad mac");
        return decoded;
      },
    });
    const rows: DbRow[] = [
      { id: "source-1", accessTokenRef: "legacy-1", refreshTokenRef: null },
      { id: "source-2", accessTokenRef: "legacy-2", refreshTokenRef: null },
    ];
    const onRowError = vi.fn();

    await migrateLegacySqliteErrorSourceCredentials(legacyDatabase(rows), credentialsStore, { onRowError });

    expect(onRowError).toHaveBeenCalledTimes(1);
    expect(onRowError).toHaveBeenCalledWith(expect.any(ErrorSourceCredentialsDecryptError), "source-1");
    await expect(credentialsStore.get("source-2")).resolves.toEqual({ accessToken: "legacy-2", refreshToken: null });
    expect(rows).toEqual([
      { id: "source-1", accessTokenRef: "legacy-1", refreshTokenRef: null },
      { id: "source-2", accessTokenRef: null, refreshTokenRef: null },
    ]);
  });
});
