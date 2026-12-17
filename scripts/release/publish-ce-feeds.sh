#!/usr/bin/env bash
# Publishes the CE updater feeds to R2 after the GitHub release is public, then deletes the build folders
# R2 still holds under each feed, since the feeds now point to the GitHub release. Files that sit next to
# the feed are kept. Each feed arrives in a folder named ce-feed-<os>-<arch>. AWS CLI 2.23+ adds checksum
# headers by default that R2 can reject, so they are sent only when a request requires them.
# Usage: publish-ce-feeds.sh <folder holding the ce-feed-* folders>
# Env: ARTIFACT_PREFIX, ASSET_BASE_URL, R2_ACCOUNT_ID, R2_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY.
set -euo pipefail
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
feeds_root="$1"
endpoint="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
shopt -s nullglob
feed_dirs=("${feeds_root}"/ce-feed-*)
if [ "${#feed_dirs[@]}" -eq 0 ]; then
  echo "No CE feeds were handed over by the build jobs; nothing was published." >&2
  exit 1
fi
for dir in "${feed_dirs[@]}"; do
  platform="${dir##*/ce-feed-}"
  channel_dir="${ARTIFACT_PREFIX}/${platform%%-*}/${platform#*-}"
  feeds=("${dir}"/*.yml)
  if [ "${#feeds[@]}" -ne 1 ]; then
    echo "Expected one feed in ${dir}, found ${#feeds[@]}; nothing more was published." >&2
    exit 1
  fi
  if ! grep -q -F "${ASSET_BASE_URL}/" "${feeds[0]}"; then
    echo "${feeds[0]} does not point to ${ASSET_BASE_URL}; nothing more was published." >&2
    exit 1
  fi
  aws s3 cp "${feeds[0]}" "s3://${R2_BUCKET}/${channel_dir}/${feeds[0]##*/}" --endpoint-url "${endpoint}" \
    --content-type "text/yaml; charset=utf-8" --cache-control "no-store, max-age=0"
  aws s3 rm "s3://${R2_BUCKET}/${channel_dir}/" --recursive --exclude "*" --include "*/*" --endpoint-url "${endpoint}"
done
