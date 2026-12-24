#!/usr/bin/env bash
# Verifies the packaged macOS app and refuses ad-hoc or non-Developer-ID signatures.
# Runs from apps/desktop. Usage: verify-developer-id.sh <path-to-app-bundle>
set -euo pipefail
app_path="$1"
DESKTOP_SKIP_SIGNATURE_CHECK=false bash scripts/verify-macos-artifact.sh "${app_path}"
codesign_output="$(codesign -dv --verbose=4 "${app_path}" 2>&1 || true)"
team_id="$(printf '%s\n' "${codesign_output}" | sed -n 's/^TeamIdentifier=//p' | head -n 1)"
authority="$(printf '%s\n' "${codesign_output}" | sed -n 's/^Authority=//p' | head -n 1)"
case "${team_id}" in
  ""|"not set"|"-")
    echo "Refusing to publish an ad-hoc or unsigned macOS app; expected a Developer ID team identity." >&2
    printf '%s\n' "${codesign_output}" >&2
    exit 1
    ;;
esac
case "${authority}" in
  "Developer ID Application:"*) ;;
  *)
    echo "Refusing to publish a non-Developer-ID macOS artifact." >&2
    printf '%s\n' "${codesign_output}" >&2
    exit 1
    ;;
esac
