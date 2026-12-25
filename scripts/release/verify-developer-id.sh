#!/usr/bin/env bash
# Verifies the packaged macOS app and refuses any signature that Apple did not issue to our own team.
# Runs from apps/desktop. Usage: verify-developer-id.sh <path-to-app-bundle>. Env: APPLE_TEAM_ID.
set -euo pipefail
app_path="$1"
if [[ ! "${APPLE_TEAM_ID:-}" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "APPLE_TEAM_ID must hold the 10-character Apple team that signs releases." >&2
  exit 1
fi
DESKTOP_SKIP_SIGNATURE_CHECK=false bash scripts/verify-macos-artifact.sh "${app_path}"
# Apple's own test for a Developer ID signature: Apple root, Developer ID CA, Developer ID Application certificate.
requirement="=anchor apple generic"
requirement+=" and certificate 1[field.1.2.840.113635.100.6.2.6] exists"
requirement+=" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
requirement+=" and certificate leaf[subject.OU] = \"${APPLE_TEAM_ID}\""
if ! codesign --verify --strict -R "${requirement}" "${app_path}"; then
  echo "Refusing to publish a macOS app without our Developer ID signature." >&2
  codesign -dv --verbose=4 "${app_path}" >&2 || true
  exit 1
fi
