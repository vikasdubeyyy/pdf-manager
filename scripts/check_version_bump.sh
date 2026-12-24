#!/usr/bin/env bash
# CI guard: a visible change needs a version bump (see the app standards).
# Usage: check_version_bump.sh <before-sha> <after-sha>
# Fails when UI/server files changed between the two commits but VERSION in app/main.py did not.
set -euo pipefail
before="${1:-}"
after="${2:-HEAD}"

if [[ -z "$before" || "$before" =~ ^0+$ ]] || ! git cat-file -e "$before^{commit}" 2>/dev/null; then
  echo "No earlier commit to compare with; skipping the version check."
  exit 0
fi

changed="$(git diff --name-only "$before" "$after" -- app/static app/main.py app/pdfops.py)"
if [[ -z "$changed" ]]; then
  echo "No app files changed; no version bump needed."
  exit 0
fi

version_line() { git show "$1:app/main.py" | grep -E '^VERSION *=' || true; }
if [[ "$(version_line "$before")" == "$(version_line "$after")" ]]; then
  echo "::error::App files changed but VERSION did not."
  echo "Bump VERSION in app/main.py (patch for a fix, minor for a feature or visible change)."
  echo "See the app standards. Changed files:"
  echo "$changed"
  exit 1
fi
echo "App files changed and VERSION was bumped: $(version_line "$after")"
