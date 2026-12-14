import { mkdir, mkdtemp, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ErrorSourceCredentialsDecryptError,
  ErrorSourceCredentialsKeychainError,
  ErrorSourceCredentialsReadError,
  ErrorSourceCredentialsStore,
  type ErrorSourceCredentialEncryption,
} from "../main/platform/app/electron/error-source-credentials-store";

const encryption: ErrorSourceCredentialEncryption = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value, "utf8"),
  decryptString: (value: Buffer) => value.toString("utf8"),
};

const temporaryDirectories: string[] = [];

afterEach(async () => {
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
});
