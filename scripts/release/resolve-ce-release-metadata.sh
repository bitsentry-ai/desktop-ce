#!/usr/bin/env bash
# Maps the requested CE channel to its R2 feed prefix, where its build files go, and whether a GitHub
# release is published. Stable and beta build files go on the GitHub release; previews stay on R2.
# An empty RELEASE_VERSION means the version of SOURCE_TAG, or the one in apps/desktop/package.json.
# Env: RELEASE_VERSION, SOURCE_TAG, RELEASE_CHANNEL, BASE_URL, GITHUB_REF_NAME, GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_OUTPUT.
set -e

if [ -z "${RELEASE_VERSION}" ]; then
  if [ -n "${SOURCE_TAG:-}" ]; then
    RELEASE_VERSION="${SOURCE_TAG#desktop-ce-v}"
  else
    RELEASE_VERSION="$(node -p "require('./apps/desktop/package.json').version")"
  fi
fi
if [ -n "${SOURCE_TAG:-}" ] && [ "${SOURCE_TAG}" != "desktop-ce-v${RELEASE_VERSION}" ]; then
  echo "Source tag ${SOURCE_TAG} does not match version ${RELEASE_VERSION}." >&2
  exit 1
fi

if [[ ! "${RELEASE_VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.+][0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid CE release version: ${RELEASE_VERSION}" >&2
  exit 1
fi

sanitized_ref="$(printf '%s' "${GITHUB_REF_NAME}" | tr '/:@' '---')"
if [ "${RELEASE_CHANNEL}" = "stable" ] && [ "${GITHUB_REF_NAME}" != "main" ]; then
  echo "Stable CE releases can only be published from main." >&2
  exit 1
fi

if [ "${RELEASE_CHANNEL}" = "stable" ]; then
  artifact_prefix="desktop-ce/releases"
  artifact_version_segment="desktop-ce-v${RELEASE_VERSION}"
  publish_release_metadata=true
elif [ "${RELEASE_CHANNEL}" = "beta" ]; then
  artifact_prefix="desktop-ce/beta/${sanitized_ref}"
  artifact_version_segment="${GITHUB_SHA}"
  publish_release_metadata=true
else
  artifact_prefix="desktop-ce/previews/${sanitized_ref}"
  artifact_version_segment="${GITHUB_SHA}"
  publish_release_metadata=false
fi

{
  echo "release_tag=desktop-ce-v${RELEASE_VERSION}"
  echo "release_version=${RELEASE_VERSION}"
  echo "release_display_version=v${RELEASE_VERSION}"
  echo "release_channel=${RELEASE_CHANNEL}"
  echo "artifact_prefix=${artifact_prefix}"
  echo "artifact_version_segment=${artifact_version_segment}"
  echo "artifact_base_url=${BASE_URL}/${artifact_prefix}"
  echo "publish_release_metadata=${publish_release_metadata}"
  if [ "${publish_release_metadata}" = "true" ]; then
    echo "asset_base_url=https://github.com/${GITHUB_REPOSITORY}/releases/download/desktop-ce-v${RELEASE_VERSION}"
  else
    echo "asset_base_url="
  fi
} >> "${GITHUB_OUTPUT}"
