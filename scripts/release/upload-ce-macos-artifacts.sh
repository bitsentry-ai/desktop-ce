#!/usr/bin/env bash
# Verifies the macOS updater manifest, then uploads the build. Stable and beta files go to the GitHub
# release, and their channel feed is published to R2 later, once every platform has built. Previews are
# only verified here; the workflow keeps them on its own run.
# Usage: upload-ce-macos-artifacts.sh <artifact_arch> <release_version>
# Env: BITSENTRY_RELEASE_CHANNEL, ASSET_BASE_URL, RELEASE_TAG, GITHUB_REPOSITORY, GH_TOKEN.
set -eo pipefail
artifact_arch="$1"
release_version="$2"
build="apps/desktop/release/build"
name="bitsentry-desktop-ce-${release_version}-macos-${artifact_arch}"
files=("${name}.dmg" "${name}.zip" "${name}.dmg.blockmap" "${name}.zip.blockmap")

if [ "${BITSENTRY_RELEASE_CHANNEL}" = "preview" ]; then
  node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/latest-mac.yml" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce-
  exit 0
fi

node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/channel-feed/latest-mac.yml" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce- --required-path-prefix "${ASSET_BASE_URL}"
paths=()
for file in "${files[@]}"; do paths+=("${build}/${file}"); done
bash scripts/release/upload-ce-release-assets.sh "${paths[@]}"
