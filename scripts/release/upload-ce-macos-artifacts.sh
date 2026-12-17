#!/usr/bin/env bash
# Verifies the macOS updater manifest, then uploads the build. Stable and beta files go to the GitHub
# release, and their channel feed is published to R2 later, once every platform has built. Previews go to
# R2 with the raw manifest beside them, and older previews of the branch are deleted.
# Usage: upload-ce-macos-artifacts.sh <arch> <artifact_arch> <release_version>
# Env: BITSENTRY_RELEASE_CHANNEL, ARTIFACT_PREFIX, ARTIFACT_VERSION_SEGMENT, ASSET_BASE_URL, RELEASE_TAG,
# GITHUB_REPOSITORY, GH_TOKEN, plus the R2_* upload settings for previews.
set -eo pipefail
arch="$1"
artifact_arch="$2"
release_version="$3"
build="apps/desktop/release/build"
name="bitsentry-desktop-ce-${release_version}-macos-${artifact_arch}"
files=("${name}.dmg" "${name}.zip" "${name}.dmg.blockmap" "${name}.zip.blockmap")

if [ "${BITSENTRY_RELEASE_CHANNEL}" = "preview" ]; then
  node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/latest-mac.yml" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce-
  object_prefix="${ARTIFACT_PREFIX}/macos/${arch}/${ARTIFACT_VERSION_SEGMENT}"
  includes=()
  for file in "${files[@]}" latest-mac.yml; do includes+=(--include "${file}"); done
  node apps/desktop/scripts/dist/upload-r2-artifacts.js --root "${build}" --prefix "${object_prefix}" "${includes[@]}" --if-no-files-found error
  bash scripts/release/prune-ce-preview.sh "macos/${arch}"
  exit 0
fi

node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/channel-feed/latest-mac.yml" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce- --required-path-prefix "${ASSET_BASE_URL}"
paths=()
for file in "${files[@]}"; do paths+=("${build}/${file}"); done
bash scripts/release/upload-ce-release-assets.sh "${paths[@]}"
