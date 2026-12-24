#!/usr/bin/env bash
# Fails before any macOS runner starts when signing secrets are missing, or when Apple
# notarization secrets are only partly configured. Prints secret names only, never values.
set -euo pipefail

if [ -z "${MAC_CSC_LINK:-}" ] || \
  { [ -z "${MAC_CSC_KEY_PASSWORD:-}" ] && [ -z "${MAC_CSC_PASSWORD:-}" ]; }; then
  echo "Missing macOS signing secrets; refusing to create an unsigned nightly." >&2
  echo "Configure MAC_CSC_LINK and MAC_CSC_KEY_PASSWORD (or MAC_CSC_PASSWORD)." >&2
  exit 1
fi

if [ -z "${APPLE_TEAM_ID:-}" ]; then
  echo "Missing APPLE_TEAM_ID; the signature of the nightly cannot be checked without it." >&2
  exit 1
fi

apple_secret_count=0
for name in APPLE_ID APPLE_APP_PASSWORD; do
  if [ -n "${!name:-}" ]; then
    apple_secret_count=$((apple_secret_count + 1))
  fi
done

if [ "${apple_secret_count}" -ne 0 ] && [ "${apple_secret_count}" -ne 2 ]; then
  echo "Apple notarization configuration is partial; provide APPLE_ID and APPLE_APP_PASSWORD together or omit both." >&2
  exit 1
fi

if [ "${apple_secret_count}" -eq 2 ]; then
  echo "Apple notarization is enabled."
else
  echo "Apple notarization is disabled explicitly; the signed artifact will still be verified before publishing."
fi
