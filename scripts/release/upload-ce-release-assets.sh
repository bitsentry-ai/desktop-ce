#!/usr/bin/env bash
# Uploads CE build files to the GitHub release for this version. Files on a draft release are replaced, so
# a rerun of a failed build works. Files on a published release are never replaced: the upload fails instead.
# Usage: upload-ce-release-assets.sh <file>...
# Env: GH_TOKEN, GITHUB_REPOSITORY, RELEASE_TAG.
set -euo pipefail
is_draft="$(gh release view "${RELEASE_TAG}" --repo "${GITHUB_REPOSITORY}" --json isDraft --jq .isDraft)"
args=(--repo "${GITHUB_REPOSITORY}")
if [ "${is_draft}" = "true" ]; then args+=(--clobber); fi
gh release upload "${RELEASE_TAG}" "$@" "${args[@]}"
