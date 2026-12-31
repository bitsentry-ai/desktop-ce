#!/usr/bin/env bash
# Verifies the Windows updater manifest, uploads the installer and blockmap, and checks that the uploaded
# files match the local build. Stable and beta files go to the GitHub release, and their channel feed is
# published to R2 later, once every platform has built. Previews are only verified here; the workflow
# keeps them on its own run.
# Usage: upload-ce-windows-artifacts.sh <release_version>
# Env: BITSENTRY_RELEASE_CHANNEL, ASSET_BASE_URL, RELEASE_TAG, GITHUB_REPOSITORY, GH_TOKEN.
set -eo pipefail
release_version="$1"
build="apps/desktop/release/build"
exe="bitsentry-desktop-ce-${release_version}-windows-x86_64.exe"

if [ "${BITSENTRY_RELEASE_CHANNEL}" = "preview" ]; then
  node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/latest.yml" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce-
  exit 0
fi

node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/channel-feed/latest.yml" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce- --required-path-prefix "${ASSET_BASE_URL}"
bash scripts/release/upload-ce-release-assets.sh "${build}/${exe}" "${build}/${exe}.blockmap"
check_dir="$(mktemp -d)"
gh release download "${RELEASE_TAG}" --repo "${GITHUB_REPOSITORY}" --dir "${check_dir}" --pattern "${exe}" --pattern "${exe}.blockmap"
for file in "${exe}" "${exe}.blockmap"; do
  if ! cmp -s "${build}/${file}" "${check_dir}/${file}"; then
    echo "The ${file} on GitHub release ${RELEASE_TAG} does not match the local build; the feed was not published." >&2
    exit 1
  fi
done
echo "Verified ${exe} and its blockmap on GitHub release ${RELEASE_TAG}."
