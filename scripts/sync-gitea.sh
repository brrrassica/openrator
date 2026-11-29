#!/usr/bin/env bash
# OpenRator — auto-sync commits to the Gitea remote (run from post-commit).
# Silent no-op when no 'gitea' remote is configured (e.g. CI checkout).
set -u

if ! git remote get-url gitea >/dev/null 2>&1; then
  exit 0
fi

if BRANCH=$(git symbolic-ref --short -q HEAD 2>/dev/null); then
  PUSH_REF="$BRANCH"
else
  # Detached HEAD (tag/CI SHA checkout): push the commit itself rather than a
  # branch ref, so the just-made commit syncs instead of a possibly-stale
  # branch. Fails safely (no force) if 'main' would not fast-forward.
  PUSH_REF="HEAD:refs/heads/main"
  DETACHED=1
fi
if ! git push -q gitea "$PUSH_REF" >/dev/null 2>&1; then
  if [ "${DETACHED:-0}" -eq 1 ]; then
    echo "openrator: gitea sync skipped — detached HEAD does not fast-forward main (offline?)" >&2
  else
    echo "openrator: gitea sync failed (offline?) — will sync on next commit" >&2
  fi
fi
exit 0