#!/usr/bin/env bash
# Publishes the CE GitHub release once every requested platform has built: writes the notes that list the
# updater feeds and takes the release out of draft. Stable becomes the latest release; other channels stay
# prereleases.
# Env: GH_TOKEN, GITHUB_REPOSITORY, RELEASE_TAG, RELEASE_VERSION, RELEASE_CHANNEL, ARTIFACT_BASE_URL.
set -euo pipefail

cat > release-body.md <<NOTES
## BitSentry Desktop CE ${RELEASE_VERSION}

Channel: ${RELEASE_CHANNEL}

The installers are attached to this release.

### Updater feeds
- macOS arm64: ${ARTIFACT_BASE_URL}/macos/arm64/latest-mac.yml
- macOS x64: ${ARTIFACT_BASE_URL}/macos/x64/latest-mac.yml
- Windows x64: ${ARTIFACT_BASE_URL}/windows/x64/latest.yml
- Linux x64: ${ARTIFACT_BASE_URL}/linux/x64/latest-linux.yml
- Linux arm64: ${ARTIFACT_BASE_URL}/linux/arm64/latest-linux-arm64.yml
NOTES
args=(--repo "${GITHUB_REPOSITORY}" --title "BitSentry Desktop CE ${RELEASE_VERSION}" --notes-file release-body.md --draft=false)
if [ "${RELEASE_CHANNEL}" = "stable" ]; then args+=(--prerelease=false --latest); fi
gh release edit "${RELEASE_TAG}" "${args[@]}"
