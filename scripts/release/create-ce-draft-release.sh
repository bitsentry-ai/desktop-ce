#!/usr/bin/env bash
# Makes sure the GitHub release for this CE version exists before any build uploads to it. A new release
# starts as a draft, so its files stay private until every requested platform has built. An existing
# release, draft or published, is reused: a later run can add platforms, but never replaces a published file.
# Env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, RELEASE_TAG, RELEASE_VERSION, RELEASE_CHANNEL.
set -euo pipefail
if gh release view "${RELEASE_TAG}" --repo "${GITHUB_REPOSITORY}" >/dev/null 2>&1; then
  echo "GitHub release ${RELEASE_TAG} exists; this run adds its files to it."
  exit 0
fi
args=(--repo "${GITHUB_REPOSITORY}" --draft --target "${GITHUB_SHA}" --title "BitSentry Desktop CE ${RELEASE_VERSION}"
  --notes "Build files upload here. The release is published when every requested platform has built.")
if [ "${RELEASE_CHANNEL}" != "stable" ]; then args+=(--prerelease); fi
gh release create "${RELEASE_TAG}" "${args[@]}"
