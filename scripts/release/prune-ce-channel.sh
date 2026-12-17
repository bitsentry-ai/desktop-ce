#!/usr/bin/env bash
# Deletes the builds in R2 that this upload replaced, for one platform folder of a CE release.
# Beta keeps what the live feed points to. Preview keeps the build this run uploaded. Stable deletes nothing.
# Usage: prune-ce-channel.sh <platform folder, e.g. macos/arm64> <feed file, e.g. latest-mac.yml>
# Env: BITSENTRY_RELEASE_CHANNEL, ARTIFACT_PREFIX, ARTIFACT_VERSION_SEGMENT, plus the R2_* settings.
set -eo pipefail
channel_dir="${ARTIFACT_PREFIX}/$1"
feed_file="$2"

case "${BITSENTRY_RELEASE_CHANNEL}" in
  beta)
    node apps/desktop/scripts/dist/prune-r2-channel.js --feed "${channel_dir}/${feed_file}"
    ;;
  preview)
    node apps/desktop/scripts/dist/prune-r2-channel.js --channel-dir "${channel_dir}" \
      --keep-segment "${ARTIFACT_VERSION_SEGMENT}" --grace-hours 1
    ;;
  *)
    echo "Release channel ${BITSENTRY_RELEASE_CHANNEL} keeps every build; nothing was deleted."
    ;;
esac
