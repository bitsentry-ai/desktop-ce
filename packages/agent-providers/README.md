# `@bitsentry-ce/agent-providers`

Standalone, **Effect-free** TypeScript engine for driving local coding-agent CLIs and Agent Client Protocol (ACP) v1/v2 agents with plain `Promise` / `AsyncIterable` APIs, no Electron dependency, and `zod` as its only runtime dependency.

## Features

- **Generic ACP Client & Session Runtime (`@bitsentry-ce/agent-providers/acp`)**
  - NDJSON JSON-RPC 2.0 over stdio (`AcpClient`) with 64 MiB line cap, typed request ID correlation, per-request timeouts (`timeoutMs: null` for `session/prompt` so multi-minute turns are never prematurely killed), fail-fast stdin writes, ANSI/secret stderr sanitization, and process-group teardown.
  - High-level `AcpSessionRuntime` covering memoized `initialize`, optional `-32000` authentication, `session/new` & `session/resume`, category-first `configOptions`, normalized `session/update` streaming (`normalizeAcpSessionUpdate`), live `usage_update`, v1 (`toolCall`) + v2 (`subject`) permission policies, and bounded cancellation grace.
- **Claude Code Provider (`@bitsentry-ce/agent-providers/claude`)**
  - Wraps `@anthropic-ai/claude-agent-sdk` (optional peer dependency) with subscription-safe env scrubbing (stripping API keys and host-session env vars), `tool_use_id` correlation across `user` `tool_result` blocks, native SDK `effort` + adaptive thinking, `terminal_reason: 'api_error'` & `rate_limit_event` handling, and mid-turn `priority: 'next'` steering.
- **Codex App-Server Provider (`@bitsentry-ce/agent-providers/codex`)**
  - Pooled `codex app-server` JSON-RPC client with per-method timeouts, `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`, `optOutNotificationMethods: ['turn/diff/updated']`, `-c thread_unload_delay_secs=0`, per-thread/per-turn `model` & top-level `effort` (reusing the same warm process across model switches), `thread/resume`, cursor-paginated `listCodexModels`, `error` (`willRetry`) handling, delta-of-`total` token usage tracking (`CodexTurnTokenUsageTracker`), modern + legacy approvals, and shared isolated HOME support.
- **OpenCode 1.x & 2.x Provider (`@bitsentry-ce/agent-providers/opencode`)**
  - Zero-dependency `OpenCode2HttpClient` talking directly over HTTP + SSE (`/api/info`, `/api/event`, `/api/session`, `/api/session/:id/prompt` with `delivery: 'steer'`, `/api/session/:id/interrupt`, `/api/session/:id/permission/:reqId/reply`) with automatic CLI fallback, SQLite lock startup retry, and major-version caching.
- **Antigravity ACP Provider (`@bitsentry-ce/agent-providers/antigravity`)**
  - Runs `agy acp` on `AcpSessionRuntime` with a throwaway `--gemini-dir` per run, so the user's saved permission rules, hooks, connectors and MCP servers never apply to a BitSentry turn. Host MCP calls are matched on `call_mcp_tool`'s `rawInput.ServerName` and `ToolName`, a model that cannot be applied stops the turn, and probes read only the exit status of `agy login --status`.
- **Fingerprinted Binary Probe Cache (`@bitsentry-ce/agent-providers/probe`)**
  - `BinaryProbeCache` keyed on binary path + `stat` fingerprint (`size`, `mtimeMs`, `ino`) with launcher-shim TTLs (`volta`, `mise`, `asdf`, `aqua`, `.cmd`), single-flight deduplication, `MISE_OFFLINE=1` for background probes, and Codex CLI version compatibility checks.

## Usage

```ts
import {
  AcpSessionRuntime,
  BinaryProbeCache,
  executeCodex,
  executeClaudeCode,
  executeOpenCode,
  executeAntigravity,
  probeCodex,
  setAgentProvidersLogger,
} from '@bitsentry-ce/agent-providers'

// Optional: inject your own logger (defaults to console).
setAgentProvidersLogger(console)

// 1. Generic ACP agent (any ACP v1 or v2 binary)
const runtime = new AcpSessionRuntime({
  client: { command: 'my-acp-agent', args: ['acp'], cwd: process.cwd() },
  clientInfo: { name: 'my-app', version: '1.0.0' },
  permissionPolicy: { accessLevel: 'auto-accept-edits' },
  onStreamDelta: (delta) => {
    if (delta.type === 'text') process.stdout.write(delta.text ?? '')
  },
})

const session = await runtime.openSession({ cwd: process.cwd() })
const result = await runtime.prompt({ sessionId: session.sessionId, prompt: 'Summarize README.md' })
await runtime.dispose()
```

## Protocol & Attribution Notes

Protocol conventions, caching strategies, and compatibility thresholds in this package were informed by upstream [T3 Code](https://github.com/pingdotgg/t3code) (MIT License, Copyright (c) 2026 T3 Tools Inc.) and the open [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) specification, independently implemented here without Effect TS.

## License

Apache-2.0
