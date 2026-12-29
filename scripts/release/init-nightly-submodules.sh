#!/usr/bin/env bash
# Points the package submodules at their HTTPS remotes and fetches them shallowly.
set -euo pipefail
git config submodule.packages/electron-trpc.url https://github.com/bitsentry-ai/electron-trpc.git
git config submodule.packages/connector-sdk.url https://github.com/bitsentry-ai/bitsentry-connector-sdk.git
git config submodule.packages/connectors/github.url https://github.com/bitsentry-ai/bitsentry-connector-github.git
git config submodule.packages/connectors/linux-cve-status.url https://github.com/bitsentry-ai/bitsentry-connector-linux-cve-status.git
git config submodule.packages/connectors/posthog.url https://github.com/bitsentry-ai/bitsentry-connector-posthog.git
git config submodule.packages/connectors/sentry.url https://github.com/bitsentry-ai/bitsentry-connector-sentry.git
git config submodule.packages/connectors/wazuh.url https://github.com/bitsentry-ai/bitsentry-connector-wazuh.git
git config submodule.packages/connectors/itop.url https://github.com/bitsentry-ai/bitsentry-connector-itop.git
git config submodule.packages/connectors/outline.url https://github.com/bitsentry-ai/bitsentry-connector-outline.git
git config submodule.packages/connectors/workos.url https://github.com/bitsentry-ai/bitsentry-connector-workos.git
git submodule update --init --depth 1 \
  packages/electron-trpc \
  packages/connector-sdk \
  packages/connectors/github \
  packages/connectors/linux-cve-status \
  packages/connectors/posthog \
  packages/connectors/sentry \
  packages/connectors/wazuh \
  packages/connectors/itop \
  packages/connectors/outline \
  packages/connectors/workos
