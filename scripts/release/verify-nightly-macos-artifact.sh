#!/usr/bin/env bash
# Refuses any signature but our own Developer ID, checks the DMG and ZIP, and writes SHA256SUMS.
# Runs from apps/desktop. Env: NIGHTLY_VERSION, APPLE_TEAM_ID.
set -euo pipefail
app_path="release/build/mac-arm64/BitSentry-Desktop.app"
dmg="release/build/bitsentry-desktop-ce-${NIGHTLY_VERSION}-macos-aarch64.dmg"
zip="release/build/bitsentry-desktop-ce-${NIGHTLY_VERSION}-macos-aarch64.zip"
bash ../../scripts/release/verify-developer-id.sh "${app_path}"
test -f "${dmg}"
test -f "${zip}"
test -f "${dmg}.blockmap"
test -f "${zip}.blockmap"
hdiutil verify "${dmg}"
unzip -t "${zip}" >/dev/null
shasum -a 256 \
  "${dmg}" \
  "${zip}" \
  "${dmg}.blockmap" \
  "${zip}.blockmap" \
  > release/build/SHA256SUMS
