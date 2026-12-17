#!/usr/bin/env bash
# Decides whether today's CE nightly runs (only from main, only with new commits since the last
# nightly tag that change the app, not only docs, tests or other workflows) and names its
# version, tag and R2 prefix.
# Env: GITHUB_REF_NAME, GITHUB_RUN_NUMBER, GITHUB_RUN_ATTEMPT, GITHUB_SHA, GITHUB_OUTPUT.
set -euo pipefail

if [ "${GITHUB_REF_NAME}" != "main" ]; then
  echo "Desktop CE nightlies may only be published from main; received ${GITHUB_REF_NAME}." >&2
  exit 1
fi

nightly_date="$(date -u +%Y%m%d)"
nightly_version="0.1.0-nightly.${nightly_date}"
nightly_tag="desktop-nightly-${nightly_date}.${GITHUB_RUN_NUMBER}.${GITHUB_RUN_ATTEMPT}"
r2_prefix="desktop-ce/nightly/${nightly_date}/${nightly_tag}"
artifact_version_segment="${GITHUB_SHA}"
last_nightly_tag="$(git tag --list 'desktop-nightly-*' --sort=-creatordate | head -n 1 || true)"
should_run=true
NOT_IN_APP_PATTERN='^docs/|\.md$|(^|/)(__tests__|tests)/|\.(spec|test)\.[cm]?[jt]sx?$|^\.github/'
NIGHTLY_WORKFLOW='.github/workflows/desktop-nightly.yml'

if [ -n "${last_nightly_tag}" ] && \
  git merge-base --is-ancestor "${last_nightly_tag}" "${GITHUB_SHA}"; then
  changed_files="$(git diff --name-only "${last_nightly_tag}" "${GITHUB_SHA}")"
  changed_app_files="$(printf '%s\n' "${changed_files}" | grep -v -E "${NOT_IN_APP_PATTERN}" || true)"
  if printf '%s\n' "${changed_files}" | grep -q -x -F "${NIGHTLY_WORKFLOW}"; then
    changed_app_files="${NIGHTLY_WORKFLOW}"
  fi
  if [ -z "${changed_app_files}" ]; then
    should_run=false
    echo "No app files changed since ${last_nightly_tag} (only docs, tests or other workflows, if anything); skipping this nightly run."
  fi
fi

{
  echo "should_run=${should_run}"
  echo "nightly_date=${nightly_date}"
  echo "nightly_version=${nightly_version}"
  echo "nightly_tag=${nightly_tag}"
  echo "r2_prefix=${r2_prefix}"
  echo "artifact_version_segment=${artifact_version_segment}"
} >> "${GITHUB_OUTPUT}"
