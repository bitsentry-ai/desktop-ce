#!/usr/bin/env bash
# Verifies the Linux updater manifest, then uploads the AppImage. Stable and beta files go to the GitHub
# release, and their channel feed is published to R2 later, once every platform has built. Previews go to
# R2 with the raw manifest beside them, and older previews of the branch are deleted.
# Usage: upload-ce-linux-artifacts.sh <arch> <artifact_arch> <update_manifest> <release_version>
# Env: BITSENTRY_RELEASE_CHANNEL, ARTIFACT_PREFIX, ARTIFACT_VERSION_SEGMENT, ASSET_BASE_URL, RELEASE_TAG,
# GITHUB_REPOSITORY, GH_TOKEN, plus the R2_* upload settings for previews.
set -eo pipefail
arch="$1"
artifact_arch="$2"
update_manifest="$3"
release_version="$4"
build="apps/desktop/release/build"
appimage="bitsentry-desktop-ce-${release_version}-linux-${artifact_arch}.AppImage"

if [ "${BITSENTRY_RELEASE_CHANNEL}" = "preview" ]; then
  node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/${update_manifest}" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce-
  node apps/desktop/scripts/dist/upload-r2-artifacts.js --root "${build}" --prefix "${ARTIFACT_PREFIX}/linux/${arch}/${ARTIFACT_VERSION_SEGMENT}" --include "${appimage}" --include "${update_manifest}" --if-no-files-found error
  bash scripts/release/prune-ce-preview.sh "linux/${arch}"
  exit 0
fi

node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/channel-feed/${update_manifest}" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce- --required-path-prefix "${ASSET_BASE_URL}"
bash scripts/release/upload-ce-release-assets.sh "${build}/${appimage}"
