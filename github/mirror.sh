#!/usr/bin/env bash
# mirror.sh — point $COMPOSE_BRANCH at $COMPOSE_BASE's tree. The fallback for
# a compose that failed for a reason other than a PR not merging (a git or API
# failure that outlived its retries): the environment then shows base rather
# than a stale composition nobody asked for. An environment tracking base is
# wrong; one silently stuck on a composition whose PRs have since changed is
# worse, because nothing about it looks broken.
#
# Still appended as one commit on the current tip where GITHUB_TOKEN allows
# it (see choose_parent), so the branch's history stays a fast-forward.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

: "${COMPOSE_BRANCH:=compose}"
: "${COMPOSE_BASE:=main}"
: "${COMPOSE_RESULT_FILE:=compose-result.json}"
BASE=$COMPOSE_BASE
BRANCH=$COMPOSE_BRANCH
RESULT_FILE=$(abspath "$COMPOSE_RESULT_FILE")

cd "$(git rev-parse --show-toplevel)"
fetch_refs "$BASE" "$BRANCH"
base_sha=$(rev "refs/remotes/origin/$BASE")
if [[ -z $base_sha ]]; then
  err "origin/$BASE not found"
  exit 1
fi
tree=$(git rev-parse "$base_sha^{tree}")
tip=$(rev "refs/remotes/origin/$BRANCH")
tip_tree=""
if [[ -n $tip ]]; then
  tip_tree=$(git rev-parse "$tip^{tree}")
fi

write_result() { # <changed> <pushed> <commit>
  jq -n \
    --arg branch "$BRANCH" --arg base "$BASE" --arg base_sha "$base_sha" \
    --arg tree "$tree" --arg commit "$3" --argjson changed "$1" --argjson pushed "$2" \
    '{branch: $branch, base: $base, base_sha: $base_sha, tree: $tree, commit: $commit,
      changed: $changed, pushed: $pushed, deleted: false, mirrored: true,
      included: [], skipped: [], held: []}' > "$RESULT_FILE"
}

if [[ "$tree" == "$tip_tree" ]]; then
  log "$BRANCH already mirrors $BASE"
  write_result false false "$tip"
  exit 0
fi

parent=$(choose_parent "$base_sha" "$tip")
commit=$(git commit-tree "$tree" -p "$parent" -m "compose: mirror $BASE@${base_sha:0:7} after a failed compose")
if ! push_branch "$BRANCH" "$commit" "$tip"; then
  err "could not push $BRANCH as a mirror of $BASE"
  exit 1
fi
log "pushed ${commit:0:7} to $BRANCH (mirror of $BASE)"
write_result true true "$commit"
