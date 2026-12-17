#!/usr/bin/env bash
# Verifies the nightly updater manifest, then publishes the nightly as a GitHub prerelease that is never
# marked latest. The prerelease holds the installers, their blockmaps, the checksums and the feed the
# nightly reads, so nothing goes to R2. Runs from apps/desktop.
# Env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, NIGHTLY_TAG, NIGHTLY_VERSION.
set -euo pipefail
build="release/build"
name="bitsentry-desktop-ce-${NIGHTLY_VERSION}-macos-aarch64"
node scripts/dist/verify-update-manifest.js \
  --manifest "${build}/latest-mac.yml" \
  --artifact-root "${build}" \
  --required-artifact-prefix bitsentry-desktop-ce-
gh release create "${NIGHTLY_TAG}" \
  "${build}/${name}.dmg" \
  "${build}/${name}.zip" \
  "${build}/${name}.dmg.blockmap" \
  "${build}/${name}.zip.blockmap" \
  "${build}/SHA256SUMS" \
  "${build}/latest-mac.yml" \
  --repo "${GITHUB_REPOSITORY}" \
  --target "${GITHUB_SHA}" \
  --title "BitSentry Desktop CE nightly ${NIGHTLY_VERSION}" \
  --notes "BitSentry Desktop CE nightly from ${GITHUB_SHA}. Stable and beta feeds are unchanged. Notarization is enabled only when all Apple credentials are configured." \
  --prerelease \
  --latest=false
