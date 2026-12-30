<div align="center">
  <img src="docs/assets/logo.png" alt="BitSentry logo" width="96" />
  <h1>BitSentry Desktop</h1>
  <p><strong>Run your runbooks from your laptop, with your own AI coding agent beside you.</strong></p>
  <p>
    <a href="https://github.com/bitsentry-ai/desktop-ce/releases"><img alt="Version" src="https://img.shields.io/github/v/release/bitsentry-ai/desktop-ce?include_prereleases&filter=desktop-ce-v*&label=version&color=00b894" /></a>
    <a href="https://github.com/bitsentry-ai/desktop-ce/actions/workflows/desktop-quality.yml"><img alt="Build and tests" src="https://img.shields.io/github/actions/workflow/status/bitsentry-ai/desktop-ce/desktop-quality.yml?branch=main&label=build%20and%20tests" /></a>
    <a href="https://github.com/bitsentry-ai/desktop-ce/actions/workflows/desktop-cli-cross-platform.yml"><img alt="macOS, Windows and Linux" src="https://img.shields.io/github/actions/workflow/status/bitsentry-ai/desktop-ce/desktop-cli-cross-platform.yml?branch=main&label=macOS%20%7C%20Windows%20%7C%20Linux" /></a>
    <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/github/license/bitsentry-ai/desktop-ce?color=blue" /></a>
  </p>
  <p>
    <a href="https://github.com/bitsentry-ai/desktop-ce/releases">Download</a> ·
    <a href="https://bitsentry.ai/desktop/">Website</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>
</div>

BitSentry Desktop is an open source app for on-call engineers. You save the checks and fixes you already trust as a runbook. When something breaks, you run it yourself, or an AI agent picks it and asks you before it runs.

It is in beta: every version is below 1.0, and things can still change between versions.

![A runbook with four shell steps that find what fills a database disk](docs/assets/runbook.png)

## What it does

- **Runbooks.** Build a list of steps and run them in order. A step can run a shell command, call an HTTP API, ask an AI agent, use a connector or read an external source. Steps can have parameters, secret values, timeouts and log filters.
- **Incidents.** Describe a problem in a chat. The agent looks at your systems, suggests a runbook and explains what it found.
- **You approve the risky parts.** In Safe Tools mode, the agent asks before it runs a runbook or changes a ticket.
- **Your own agents.** It works with the coding agents that you already have on your machine: Claude Code, Codex, OpenCode and Antigravity.
- **Connectors.** Link the tools you use, with one or more connections each.
- **MCP.** Give the agents your own MCP servers, and let other apps use BitSentry with a personal key.

### Connectors

| Connector | What it does |
| --- | --- |
| [GitHub](https://github.com/bitsentry-ai/bitsentry-connector-github) | Read repositories and issues |
| [iTop](https://github.com/bitsentry-ai/bitsentry-connector-itop) | Read and write tickets and other iTop objects |
| [Linux CVE status](https://github.com/bitsentry-ai/bitsentry-connector-linux-cve-status) | Check findings against Ubuntu and Debian fix data |
| [Linux CVE remediation](https://github.com/bitsentry-ai/bitsentry-connector-linux-cve-remediate) | Install approved package fixes over SSH |
| [Outline](https://github.com/bitsentry-ai/bitsentry-connector-outline) | Search, read and write documents |
| [PostHog](https://github.com/bitsentry-ai/bitsentry-connector-posthog) | Query projects and events |
| [Sentry](https://github.com/bitsentry-ai/bitsentry-connector-sentry) | Read projects and issues |
| [Wazuh](https://github.com/bitsentry-ai/bitsentry-connector-wazuh) | Search alerts and vulnerability findings |
| [WorkOS](https://github.com/bitsentry-ai/bitsentry-connector-workos) | Manage organizations, users and access |

To write your own, start with the [Connector SDK](https://github.com/bitsentry-ai/bitsentry-connector-sdk).

## Install

Download the file for your computer from the [releases page](https://github.com/bitsentry-ai/desktop-ce/releases). Pick the newest release named "BitSentry Desktop CE".

| System | File |
| --- | --- |
| macOS, Apple silicon | `…-macos-aarch64.dmg` |
| macOS, Intel | `…-macos-x86_64.dmg` |
| Windows, 64-bit | `…-windows-x86_64.exe` |
| Linux, x86-64 | `…-linux-x86_64.AppImage` |
| Linux, ARM64 | `…-linux-aarch64.AppImage` |

The Windows installer is not signed yet, so Windows can show a warning before it starts.

To use AI steps and incident chats, install and sign in to at least one of the agents above. Runbooks without an AI step work without an agent.

## Your data

Runbooks, chats, history and credentials stay on your computer. Credentials are kept in the system keychain or in encrypted storage. BitSentry Desktop needs no BitSentry account.

Data leaves your computer in these cases:

- **Targets that you choose.** Runbook steps and connectors contact the hosts and services that you set up.
- **Your AI agent.** The agent sends your chat and the results it reads to its own model provider.
- **Usage and crash reports.** Beta builds always send anonymous usage and crash reports, with passwords, tokens and IP addresses removed. In a stable build this is off until you turn it on.
- **Updates and connectors.** The app looks for new versions and downloads the connectors that you install.

## Community Edition and Pro

This repository is the Community Edition (CE), which is free. BitSentry Desktop Pro is built on the same code and adds AI providers that you use with an API key.

## Build it yourself

You need Git, [pnpm](https://pnpm.io) 10 and the Node.js version in [`.nvmrc`](.nvmrc).

```sh
git clone https://github.com/bitsentry-ai/desktop-ce.git
cd desktop-ce
git config url."https://github.com/".insteadOf "git@github.com:"
git submodule update --init --recursive
pnpm run setup
pnpm run desktop:qa:isolated
```

The last command starts the app with a temporary profile, so it does not touch the data of an installed copy. Run `pnpm run desktop:quality` to typecheck, test and build.

| Folder | What is in it |
| --- | --- |
| `apps/desktop` | The Electron app: React 19, with SQLite for local data |
| `packages/core` | Runbooks, connectors and the other shared logic |
| `packages/components` | Shared screens and UI parts |
| `packages/coding-agents`, `packages/agent-providers` | The link to each coding agent |
| `packages/desktop-cli` | The `bitsentry` command line tool |
| `packages/i18n` | Texts in English, French, Indonesian and Chinese |
| `packages/connectors/*`, `packages/connector-sdk` | Connectors and their SDK, each in its own repository |

## Versions

A version tag looks like `desktop-ce-v0.12.14`. While the app is below 1.0:

- **Minor** (`0.12.0`): a group of new features, or a breaking change.
- **Patch** (`0.12.14`): any other change that ships in the app.

Docs, tests and CI do not change the version. Only the last patch of each minor version has a tag. To make a release, set the version in every `package.json`, merge, then run the "Desktop CE Release" workflow.

Releases named "Connector downloads for the app" are not versions of the app. The app installs its connectors from them.

## Contributing

Open an [issue](https://github.com/bitsentry-ai/desktop-ce/issues) or a pull request. Read [AGENTS.md](AGENTS.md) for the rules that the checks enforce, and the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache-2.0](LICENSE)
