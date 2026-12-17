#!/usr/bin/env bash
# Deletes the older preview builds of this branch in one platform folder, keeping the build this run
# uploaded and anything written in the last hour.
# Usage: prune-ce-preview.sh <platform folder, e.g. macos/arm64>
# Env: ARTIFACT_PREFIX, ARTIFACT_VERSION_SEGMENT, plus the R2_* settings.
set -eo pipefail
node apps/desktop/scripts/dist/prune-r2-channel.js --channel-dir "${ARTIFACT_PREFIX}/$1" \
  --keep-segment "${ARTIFACT_VERSION_SEGMENT}" --grace-hours 1
