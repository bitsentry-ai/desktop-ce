import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderReplyError, setAgentProcessRuntimeForTesting } from "@bitsentry-ce/agent-providers/process";

const execFileMock = vi.fn();
setAgentProcessRuntimeForTesting({ execFile: execFileMock });

import { ChildProcess } from "child_process";
import { inspect } from "node:util";
import { codingAgentsLogger, setCodingAgentsLoggerForTesting } from "@bitsentry-ce/coding-agents/logger";
import {
  CodingAgentsProviderService,
  type CodingAgentsProviderDependencies,
  type CodingAgentsSettingsStore,
} from "@bitsentry-ce/coding-agents/coding-agents-provider.service";
import { AI_PROVIDER_FAILED } from "@bitsentry-ce/core/features/agent-runtime/types";
import {
  getCatalogModel,
  getCatalogModelIds,
} from "@bitsentry-ce/core/features/llm/modelCatalog";

const cli = {
  detectBinary: vi.fn(),
  doctor: vi.fn(),
  probeClaudeCode: vi.fn(),
  probeCodex: vi.fn(),
  probeOpenCode: vi.fn(),
  probeAntigravity: vi.fn(),
  executeClaudeCode: vi.fn(),
  executeCodex: vi.fn(),
  executeOpenCode: vi.fn(),
  executeAntigravity: vi.fn(),
};

const {
  detectBinary,
  probeCodex,
  probeOpenCode,
  executeCodex,
  executeOpenCode,
} = cli;

function createDbMock(): CodingAgentsSettingsStore {
  return {
    setting: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue(null),
    },
  };
}

function createService(
  db: CodingAgentsSettingsStore,
): CodingAgentsProviderService {
  const dependencies: CodingAgentsProviderDependencies = {
    executeOpenCode: cli.executeOpenCode as never,
    executeClaudeCode: cli.executeClaudeCode as never,
    executeCodex: cli.executeCodex as never,
    executeAntigravity: cli.executeAntigravity as never,
    detectBinary: cli.detectBinary as never,
    doctor: cli.doctor as never,
    probeClaudeCode: cli.probeClaudeCode as never,
    probeCodex: cli.probeCodex as never,
    probeOpenCode: cli.probeOpenCode as never,
    probeAntigravity: cli.probeAntigravity as never,
    reportError: vi.fn(),
  };
  return new CodingAgentsProviderService(db, dependencies);
}

describe("CodingAgentsProviderService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("silently detects and uses the resolved codex binary without changing the saved path", async () => {
    vi.mocked(detectBinary).mockResolvedValue("/opt/homebrew/bin/codex");
    vi.mocked(probeCodex).mockResolvedValue({
      installed: true,
      version: "0.42.0",
      auth: { status: "authenticated" },
      status: "ready",
    });
    vi.mocked(executeCodex).mockImplementation(({ binaryPath, prompt }) =>
      Promise.resolve({
        output: `${binaryPath}:${prompt}`,
      }),
    );

    const db = createDbMock();
    const service = createService(db);
    await service.saveSettings({
      codex: {
        enabled: true,
        binaryPath: "codex",
      },
    });

    const result = await service.execute(
      "codex",
      "hello",
      new AbortController(),
    );

    expect(result.output).toBe("/opt/homebrew/bin/codex:hello");
    expect(service.getSettings().codex.binaryPath).toBe("codex");
    expect(service.getSettings().codex.lastProbe?.status).toBe("ready");
  });

  it("never saves the defaults over settings that it could not read", async () => {
    const db = createDbMock();
    const saved = { codex: { enabled: true, binaryPath: "/opt/codex", codexArgs: ["--profile", "work"] } };
    vi.mocked(db.setting.findUnique)
      .mockRejectedValueOnce(new Error("database is locked"))
      .mockResolvedValue({ value: JSON.stringify(saved) });
    const service = createService(db);
    await service.loadSettings();

    await expect(service.saveSettings({ codex: { ...service.getSettings().codex, enabled: false } })).rejects.toThrow("could not be read");
    expect(db.setting.upsert).not.toHaveBeenCalled();

    expect((await service.getEditableSettings()).codex).toMatchObject(saved.codex);
    expect((await service.saveSettings({ codex: { ...service.getSettings().codex, enabled: false } })).codex)
      .toMatchObject({ ...saved.codex, enabled: false });
  });

  it("fails before execution when the silent startup probe still reports an error", async () => {
    vi.mocked(detectBinary).mockResolvedValue("/opt/homebrew/bin/codex");
    vi.mocked(probeCodex).mockResolvedValue({
      installed: true,
      version: "0.42.0",
      auth: { status: "unknown" },
      status: "error",
      errorKind: "app_server_init_failed",
      message: "Codex app-server probe failed: initialize failed",
    });
    vi.mocked(executeCodex).mockRejectedValue(
      new Error("execute should not run"),
    );

    const db = createDbMock();
    const service = createService(db);
    await service.saveSettings({
      codex: {
        enabled: true,
        binaryPath: "codex",
      },
    });

    await expect(
      service.execute("codex", "hello", new AbortController()),
    ).rejects.toThrow("Codex app-server probe failed: initialize failed");
  });

  it("uses the detected OpenCode binary when syncing models", async () => {
    vi.mocked(detectBinary).mockResolvedValue("/opt/homebrew/bin/opencode");
    execFileMock.mockImplementation(
      (command, args, options, callback) => {
        let cb = callback;
        if (typeof options === "function") {
          cb = options;
        }
        if (
          command === "/opt/homebrew/bin/opencode" &&
          Array.isArray(args) &&
          args.join("\u0000") ===
            ["--provider", "github-copilot", "models"].join("\u0000")
        ) {
          cb?.(null, "resolved/opencode-model\n", "");
        } else {
          cb?.(new Error("unexpected models command"), "", "");
        }
        return new ChildProcess();
      },
    );

    const db = createDbMock();
    const service = createService(db);
    await service.saveSettings({
      opencode: {
        enabled: true,
        binaryPath: "opencode",
        opencodeArgs: ["--provider", "github-copilot"],
      },
    });

    const models = await service.listModels("opencode");

    expect(models).toEqual(["resolved/opencode-model"]);
  });

  it("uses catalog Antigravity models without spawning Antigravity ACP during model sync", async () => {
    const db = createDbMock();
    const service = createService(db);
    await service.saveSettings({
      antigravity: {
        enabled: true,
        binaryPath: "agy",
      },
    });

    const models = await service.listModels("antigravity");

    expect(models).toEqual(getCatalogModelIds("antigravity"));
    expect(models.length).toBeGreaterThan(0);
    for (const modelId of models) {
      expect(getCatalogModel("antigravity", modelId)).toBeDefined();
    }
    expect(detectBinary).not.toHaveBeenCalled();
    expect(service.getSettings().antigravity.binaryPath).toBe("agy");
  });

  it("drops saved Cursor settings and starts Antigravity disabled", async () => {
    const db = createDbMock();
    vi.mocked(db.setting.findUnique).mockResolvedValue({
      value: JSON.stringify({ cursor: { enabled: true, binaryPath: "cursor-agent" } }),
    });
    const service = createService(db);

    const settings = await service.loadSettings();

    expect(Object.keys(settings).sort()).toEqual(["antigravity", "claudeCode", "codex", "opencode"]);
    expect(settings.antigravity).toEqual({ enabled: false, binaryPath: "agy" });
  });

  it("silently detects and uses the resolved opencode binary without changing the saved path", async () => {
    vi.mocked(detectBinary).mockResolvedValue("/opt/homebrew/bin/opencode");
    vi.mocked(probeOpenCode).mockImplementation((binaryPath, opencodeArgs) => {
      let status: "ready" | "error" = "error";
      if (
        binaryPath === "/opt/homebrew/bin/opencode" &&
        JSON.stringify(opencodeArgs) ===
          JSON.stringify(["--provider", "github-copilot"])
      ) {
        status = "ready";
      }
      return Promise.resolve({
        installed: true,
        version: "0.7.0",
        auth: { status: "authenticated" },
        status,
      });
    });
    vi.mocked(executeOpenCode).mockImplementation(
      ({ binaryPath, opencodeArgs, prompt }) => {
        let opencodeArgsText = "";
        if (opencodeArgs !== undefined) {
          opencodeArgsText = opencodeArgs.join(" ");
        }
        return Promise.resolve({
          output: `${binaryPath}:${opencodeArgsText}:${prompt}`,
        });
      },
    );

    const db = createDbMock();
    const service = createService(db);
    await service.saveSettings({
      opencode: {
        enabled: true,
        binaryPath: "opencode",
        opencodeArgs: ["--provider", "github-copilot"],
      },
    });

    const result = await service.execute(
      "opencode",
      "hello",
      new AbortController(),
    );

    expect(result.output).toBe(
      "/opt/homebrew/bin/opencode:--provider github-copilot:hello",
    );
    expect(service.getSettings().opencode.binaryPath).toBe("opencode");
    expect(service.getSettings().opencode.lastProbe?.status).toBe("ready");
  });

  it('retries OpenCode model sync when its database is briefly locked', async () => {
    vi.mocked(detectBinary).mockResolvedValue(null)
    let attempts = 0
    execFileMock.mockImplementation((_command, _args, options, callback) => {
      let cb = callback
      if (typeof options === 'function') {
        cb = options
      }
      attempts += 1
      if (attempts === 1) {
        cb?.(
          new Error(
            'Command failed: opencode models\nError: Unexpected error\n\ndatabase is locked',
          ),
          '',
          'Error: Unexpected error\n\ndatabase is locked',
        )
        return new ChildProcess()
      }

      cb?.(null, 'opencode/big-pickle\n', '')
      return new ChildProcess()
    })

    const db = createDbMock()
    const service = createService(db)
    await service.saveSettings({
      opencode: {
        enabled: true,
        binaryPath: 'opencode',
      },
    })

    const models = await service.listModels('opencode')

    expect(models).toEqual(['opencode/big-pickle'])
  })

  it('keeps a key out of the log at every depth', () => {
    const key = 'sk-or-v1-0123456789abcdef'
    const warn = vi.fn()
    setCodingAgentsLoggerForTesting({ info: vi.fn(), warn, error: vi.fn() })

    codingAgentsLogger.warn(`line ${key}`, new Error('failed', { cause: new Error(key) }), { args: { lines: [key] }, error: new Error(key) })

    expect(inspect(warn.mock.calls, { depth: null })).toContain("args: { lines: [ '[REDACTED_KEY]' ] }")
    expect(inspect(warn.mock.calls, { depth: null })).not.toContain(key)
  })

  it('hides a key that OpenCode prints when its model list fails', async () => {
    const key = 'sk-or-v1-0123456789abcdef'
    vi.mocked(detectBinary).mockResolvedValue(null)
    execFileMock.mockImplementation((_command, _args, _options, callback) => {
      callback?.(new Error('Command failed: opencode models'), '', `Unauthorized: ${key}`)
      return new ChildProcess()
    })

    const error: unknown = await createService(createDbMock()).listModels('opencode').catch((cause: unknown) => cause)

    expect(String(error)).toContain('Unauthorized: [REDACTED_KEY]')
  })

  it('hides a key that an agent repeats in its error, its stack and its cause', async () => {
    cli.probeCodex.mockResolvedValue({ installed: true, version: '1.0.0', auth: { status: 'authenticated' }, status: 'ready' })
    const cause = new DOMException('401 Incorrect API key provided: "refused-key-0123456789"')
    cli.executeCodex.mockRejectedValue(new Error('OPENAI_API_KEY=refused-key-0123456789 failed', { cause }))
    const service = createService(createDbMock())
    await service.saveSettings({ codex: { enabled: true, binaryPath: 'codex' } })

    const error = await service.execute('codex', 'hello', new AbortController()).catch((caught: unknown) => caught)

    expect(String(error)).toBe('Error: OPENAI_API_KEY=[REDACTED] failed')
    expect(cause.message).toBe('401 Incorrect API key provided: "[REDACTED]"')
    expect(inspect(error)).not.toContain('refused-key')
  })

  it('shows a plain sentence instead of what the AI provider replied through an agent', async () => {
    cli.probeCodex.mockResolvedValue({ installed: true, version: '1.0.0', auth: { status: 'authenticated' }, status: 'ready' })
    const reply = new ProviderReplyError('Incorrect API key provided: sk-proj-****wxyz. See https://provider.example/acme/keys.')
    const service = createService(createDbMock())
    await service.saveSettings({ codex: { enabled: true, binaryPath: 'codex' } })
    const run = () => service.execute('codex', 'hello', new AbortController())

    cli.executeCodex.mockRejectedValueOnce(new Error(`Codex account access unauthorized: ${reply.message}`, { cause: reply }))
    await expect(run()).rejects.toEqual(new Error(AI_PROVIDER_FAILED))
    cli.executeCodex.mockRejectedValueOnce(new Error('Codex app-server closed: exit'))
    await expect(run()).rejects.toThrow('Codex app-server closed: exit')
  })

  it('dedupes concurrent OpenCode model sync requests', async () => {
    vi.mocked(detectBinary).mockResolvedValue(null)
    let completeModelsCommand: ((stdout: string) => void) | undefined
    execFileMock.mockImplementation((_command, _args, options, callback) => {
      let cb = callback
      if (typeof options === 'function') {
        cb = options
      }
      if (cb === undefined || cb === null) {
        throw new Error('Expected execFile callback')
      }
      completeModelsCommand = (stdout: string) => {
        cb(null, stdout, '')
      }
      return new ChildProcess()
    })

    const db = createDbMock()
    const service = createService(db)
    await service.saveSettings({
      opencode: {
        enabled: true,
        binaryPath: 'opencode',
      },
    })

    const first = service.listModels('opencode')
    const second = service.listModels('opencode')
    await vi.waitFor(() => { expect(execFileMock).toHaveBeenCalledTimes(1) })
    completeModelsCommand?.('opencode/big-pickle\n')
    await expect(Promise.all([first, second])).resolves.toEqual([
      ['opencode/big-pickle'],
      ['opencode/big-pickle'],
    ])
  })

  it('reuses cached probe state across turns without spawning extra probes or DB writes', async () => {
    vi.mocked(detectBinary).mockResolvedValue('/opt/homebrew/bin/codex')
    vi.mocked(probeCodex).mockResolvedValue({
      installed: true,
      version: '0.159.0',
      auth: { status: 'authenticated' },
      status: 'ready',
    })
    vi.mocked(executeCodex).mockImplementation(({ prompt }) =>
      Promise.resolve({ output: `reply:${prompt}` }),
    )

    const db = createDbMock()
    const service = createService(db)
    await service.saveSettings({
      codex: {
        enabled: true,
        binaryPath: 'codex',
      },
    })
    vi.mocked(db.setting.upsert).mockClear()

    const first = await service.execute('codex', 'turn-1', new AbortController())
    const second = await service.execute('codex', 'turn-2', new AbortController())

    expect(first.output).toBe('reply:turn-1')
    expect(second.output).toBe('reply:turn-2')
    expect(detectBinary).toHaveBeenCalledTimes(1)
    expect(probeCodex).toHaveBeenCalledTimes(1)
    expect(db.setting.upsert).toHaveBeenCalledTimes(1)
  })

  it('caches OpenCode model lists across sequential calls and invalidates on settings change or probe', async () => {
    vi.mocked(detectBinary).mockResolvedValue('/opt/homebrew/bin/opencode')
    vi.mocked(probeOpenCode).mockResolvedValue({
      installed: true,
      version: '2.0.0',
      auth: { status: 'authenticated' },
      status: 'ready',
    })
    let calls = 0
    execFileMock.mockImplementation((_command, _args, options, callback) => {
      let cb = callback
      if (typeof options === 'function') {
        cb = options
      }
      calls += 1
      cb?.(null, `opencode/model-${calls}\n`, '')
      return new ChildProcess()
    })

    const db = createDbMock()
    const service = createService(db)
    await service.saveSettings({
      opencode: {
        enabled: true,
        binaryPath: 'opencode',
      },
    })

    const first = await service.listModels('opencode')
    const second = await service.listModels('opencode')
    expect(first).toEqual(['opencode/model-1'])
    expect(second).toEqual(['opencode/model-1'])

    await service.probe('opencode')
    const afterProbe = await service.listModels('opencode')
    expect(afterProbe).toEqual(['opencode/model-2'])

    await service.saveSettings({
      opencode: {
        enabled: true,
        binaryPath: '/usr/local/bin/opencode',
      },
    })
    const afterSettingsChange = await service.listModels('opencode')
    expect(afterSettingsChange).toEqual(['opencode/model-3'])
  })

  it('passes persisted non-array provider args to doctor as undefined', async () => {
    const db = createDbMock();
    vi.mocked(db.setting.findUnique).mockResolvedValue({
      value: JSON.stringify({
        codex: { enabled: true, binaryPath: 'codex', codexArgs: '--model' },
      }),
    });
    const service = createService(db);
    await service.loadSettings();
    vi.mocked(cli.doctor).mockResolvedValue({
      provider: 'codex',
      binaryPath: 'codex',
      probe: {
        installed: true,
        version: '0.42.0',
        auth: { status: 'authenticated' },
        status: 'ready',
      },
    });

    await service.runDoctor('codex');

    expect(cli.doctor).toHaveBeenCalledWith('codex', 'codex', undefined);
  });

  it('passes persisted mixed-element provider args through to doctor', async () => {
    const db = createDbMock();
    vi.mocked(db.setting.findUnique).mockResolvedValue({
      value: JSON.stringify({
        codex: {
          enabled: true,
          binaryPath: 'codex',
          codexArgs: ['--model', 5],
        },
      }),
    });
    const service = createService(db);
    await service.loadSettings();
    vi.mocked(cli.doctor).mockResolvedValue({
      provider: 'codex',
      binaryPath: 'codex',
      probe: {
        installed: true,
        version: '0.42.0',
        auth: { status: 'authenticated' },
        status: 'ready',
      },
    });

    await service.runDoctor('codex');

    expect(cli.doctor).toHaveBeenCalledWith('codex', 'codex', ['--model', 5]);
  });
  it.each([
    { version: '2.5.1', expectedArgs: ['models', '--standalone'] },
    { version: '1.3.0', expectedArgs: ['models'] },
  ])('lists OpenCode $version models without leaving a background service running', async ({ version, expectedArgs }) => {
    vi.mocked(detectBinary).mockResolvedValue('/opt/homebrew/bin/opencode');
    vi.mocked(probeOpenCode).mockResolvedValue({
      installed: true,
      version,
      auth: { status: 'authenticated' },
      status: 'ready',
    });
    execFileMock.mockImplementation((_command, _args, options, callback) => {
      let cb = callback;
      if (typeof options === 'function') {
        cb = options;
      }
      cb?.(null, 'opencode/big-pickle\n', '');
      return new ChildProcess();
    });
    const service = createService(createDbMock());
    await service.saveSettings({ opencode: { enabled: true, binaryPath: 'opencode' } });
    await service.probe('opencode');

    await service.listModels('opencode');

    const args: unknown = execFileMock.mock.calls.at(-1)?.[1];
    expect(Array.isArray(args) ? args.slice(-expectedArgs.length) : args).toEqual(expectedArgs);
  });
});
