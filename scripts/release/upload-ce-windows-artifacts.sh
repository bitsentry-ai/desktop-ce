#!/usr/bin/env bash
# Verifies the Windows updater manifest, uploads the installer and blockmap, and checks that the uploaded
# files match the local build. Stable and beta files go to the GitHub release, and their channel feed is
# published to R2 later, once every platform has built. Previews go to R2 with the raw manifest beside
# them, and older previews of the branch are deleted.
# Usage: upload-ce-windows-artifacts.sh <release_version>
# Env: BITSENTRY_RELEASE_CHANNEL, ARTIFACT_PREFIX, ARTIFACT_VERSION_SEGMENT, ASSET_BASE_URL, RELEASE_TAG,
# GITHUB_REPOSITORY, GH_TOKEN, plus the R2_* upload settings for previews.
set -eo pipefail
release_version="$1"
build="apps/desktop/release/build"
exe="bitsentry-desktop-ce-${release_version}-windows-x86_64.exe"

if [ "${BITSENTRY_RELEASE_CHANNEL}" = "preview" ]; then
  object_prefix="${ARTIFACT_PREFIX}/windows/x64/${ARTIFACT_VERSION_SEGMENT}"
  node apps/desktop/scripts/dist/verify-update-manifest.js --manifest "${build}/latest.yml" --artifact-root "${build}" --required-artifact-prefix bitsentry-desktop-ce-
  node apps/desktop/scripts/dist/upload-r2-artifacts.js --root "${build}" --prefix "${object_prefix}" \
    --include "${exe}" --include "${exe}.blockmap" --if-no-files-found error
  node apps/desktop/scripts/dist/verify-r2-artifacts.js --manifest "${build}/latest.yml" --object-prefix "${object_prefix}" \
    --exe "${build}/${exe}" --blockmap "${build}/${exe}.blockmap"
  node apps/desktop/scripts/dist/upload-r2-artifacts.js --root "${build}" --prefix "${object_prefix}" --include latest.yml --if-no-files-found error
  bash scripts/release/prune-ce-preview.sh windows/x64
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
