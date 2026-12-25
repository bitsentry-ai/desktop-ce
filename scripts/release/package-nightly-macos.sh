#!/usr/bin/env bash
# Builds and packages the signed CE nightly for macOS arm64 from apps/desktop. Notarization (the
# afterSign hook) runs only when APPLE_ID, APPLE_APP_PASSWORD and APPLE_TEAM_ID are all set.
# The updater feed is the nightly's own GitHub prerelease, so a nightly never updates to another build.
# Env: NIGHTLY_VERSION, NIGHTLY_TAG, GITHUB_REPOSITORY, CSC_*, APPLE_*.
set -euo pipefail
: "${CSC_LINK:?Missing macOS signing secret MAC_CSC_LINK}"
: "${CSC_KEY_PASSWORD:?Missing macOS signing secret MAC_CSC_KEY_PASSWORD or MAC_CSC_PASSWORD}"
node -e "const fs=require('node:fs'); const p='package.json'; const j=JSON.parse(fs.readFileSync(p,'utf8')); j.version=process.env.NIGHTLY_VERSION; fs.writeFileSync(p, JSON.stringify(j,null,2)+'\\n')"
pnpm run build:shared-cli
pnpm run build:notarize-hook
pnpm run build:cli-bundle
pnpm run prepare:native-deps -- --arch=arm64
pnpm run build

export DESKTOP_UPDATE_BASE_URL="https://github.com/${GITHUB_REPOSITORY}/releases/download/${NIGHTLY_TAG}"
export DESKTOP_ARTIFACT_NAME="bitsentry-desktop-ce-\${version}-macos-aarch64.\${ext}"
if [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_APP_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
  export DESKTOP_ENABLE_AFTER_SIGN=true
else
  export DESKTOP_ENABLE_AFTER_SIGN=false
fi

bash scripts/create-ci-builder-config.sh electron-builder.ci.yml
bash scripts/normalize-ce-builder-config.sh electron-builder.ci.yml "$DESKTOP_ARTIFACT_NAME"
npx electron-builder build \
  --config electron-builder.ci.yml \
  --mac \
  --arm64 \
  --publish never
