#!/usr/bin/env bash
# Verifies the Linux updater manifest, then uploads the AppImage. Stable and beta files go to the GitHub
# release, and their channel feed is published to R2 later, once every platform has built. Previews are
# only verified here; the workflow keeps them on its own run.
# Usage: upload-ce-linux-artifacts.sh <artifact_arch> <update_manifest> <release_version>
# Env: BITSENTRY_RELEASE_CHANNEL, ASSET_BASE_URL, RELEASE_TAG, GITHUB_REPOSITORY, GH_TOKEN.
set -eo pipefail
artifact_arch="$1"
update_manifest="$2"
release_version="$3"
build="apps/desktop/release/build"
appimage="bitsentry-desktop-ce-${release_version}-linux-${artifact_arch}.AppImage"

if [ "${BITSENTRY_RELEASE_CHANNEL}" = "preview" ]; then
  node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/${update_manifest}" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce-
  exit 0
fi

node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/channel-feed/${update_manifest}" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce- --required-path-prefix "${ASSET_BASE_URL}"
bash scripts/release/upload-ce-release-assets.sh "${build}/${appimage}"
