import { beforeEach, describe, expect, it, vi } from "vitest";
import log from "electron-log";
import type { DesktopSentryPort } from "@bitsentry-ce/core/features/analytics";

vi.spyOn(log, "info").mockImplementation(() => undefined);
vi.spyOn(log, "warn").mockImplementation(() => undefined);

type SentryClientOptions = Parameters<DesktopSentryPort["init"]>[0];

let startedClients: SentryClientOptions[] = [];

const importSentryModule = async (
  releaseChannel = "stable",
  init: DesktopSentryPort["init"] = (options) => {
    startedClients.push(options);
  },
) => {
  vi.resetModules();
  process.env.BITSENTRY_SENTRY_DSN = "https://public@example.invalid/1";
  process.env.BITSENTRY_RELEASE_CHANNEL = releaseChannel;
  globalThis.__BITSENTRY_TEST_LOAD_SENTRY_MAIN__ = () =>
    Promise.resolve({
      IPCMode: { Classic: "classic" },
      init,
      close: () => Promise.resolve(true),
      captureException: () => undefined,
      captureMessage: () => undefined,
      addBreadcrumb: () => undefined,
      startInactiveSpan: () => ({ end: () => undefined }),
      setTag: () => undefined,
      setContext: () => undefined,
    });
  return import("@bitsentry-ce/desktop-cli/runtime/desktop-sentry");
};

const createDb = ({
  primary = null,
}: {
  primary?: string | null;
} = {}) => ({
  setting: {
    findUnique: ({ where: { key } }: { where: { key: string } }) => {
      if (key === "telemetry.enabled" && primary !== null) {
        return Promise.resolve({ key, value: primary });
      }

      return Promise.resolve(null);
    },
  },
});

describe("desktop Sentry consent", () => {
  beforeEach(() => {
    startedClients = [];
    delete process.env.BITSENTRY_SENTRY_DSN;
    delete process.env.BITSENTRY_RELEASE_CHANNEL;
    delete globalThis.__BITSENTRY_TEST_LOAD_SENTRY_MAIN__;
  });

  it("does not initialize on stable first launch without an opt-in setting", async () => {
    const sentry = await importSentryModule();

    await sentry.initSentryIfEnabled(createDb() as never);

    expect(startedClients).toEqual([]);
  });

  it("initializes on beta first launch when no preference has been saved yet", async () => {
    const sentry = await importSentryModule("beta");

    await sentry.initSentryIfEnabled(createDb() as never);

    expect(startedClients).toMatchObject([
      { dsn: "https://public@example.invalid/1" },
    ]);
  });

  it("does not initialize when telemetry was disabled", async () => {
    const sentry = await importSentryModule();

    await sentry.initSentryIfEnabled(createDb({ primary: "false" }) as never);

    expect(startedClients).toEqual([]);
  });

  it("starts without screenshots, local variables or personal data once telemetry consent is given", async () => {
    const sentry = await importSentryModule();

    await sentry.initSentryIfEnabled(createDb({ primary: "true" }) as never);

    expect(startedClients).toMatchObject([
      {
        dsn: "https://public@example.invalid/1",
        attachScreenshot: false,
        includeLocalVariables: false,
        sendDefaultPii: false,
      },
    ]);
    expect(
      startedClients[0].integrations([
        { name: "Console" },
        { name: "ContextLines" },
        { name: "LocalVariables" },
        { name: "LocalVariablesAsync" },
        { name: "Screenshots" },
      ]),
    ).toEqual([{ name: "Console" }]);
  });

  it("swallows sentry init failures so startup can continue", async () => {
    const sentry = await importSentryModule("beta", () => {
      throw new Error("boom");
    });

    await expect(
      sentry.initSentryIfEnabled(createDb() as never),
    ).resolves.toBeUndefined();
  });
});
