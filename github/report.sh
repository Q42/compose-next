#!/usr/bin/env bash
# report.sh — apply/clear the conflict label and notify on genuinely new
# conflicts, given compose.sh's JSON result in $COMPOSE_RESULT_FILE.
#
# A skipped PR is invisible unless someone says so: its checks are green, its
# branch is fine, and the only symptom is that its changes never appear on the
# environment. So every PR that did not merge gets the conflict label and one
# comment explaining what clashed with what. A held PR (failing checks) gets
# neither: the red check is already on the PR.
#
# This is reporting, and reporting must never be what stops a deploy. It runs
# after the branch is pushed, every call is best-effort, and whatever fails
# here is retried by the next run.
#
# Label presence and the comment are two independent facts, checked and
# retried independently: adding the label first and only then commenting
# would make a comment that failed right after a successful label-add look
# "already notified" forever.
#
# The notification marker keys on the PR's head SHA only, not base's: the
# caller also runs on every push to base, and a marker that moved with base
# would re-notify a PR sitting in the same unfixed conflict on every push.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

REPO="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY must be set}"
: "${COMPOSE_LABELS:=compose}"
: "${COMPOSE_BRANCH:=compose}"
: "${COMPOSE_RESULT_FILE:=compose-result.json}"
first_label="${COMPOSE_LABELS%%,*}"
first_label="${first_label#"${first_label%%[![:space:]]*}"}"
first_label="${first_label%"${first_label##*[![:space:]]}"}"
: "${COMPOSE_CONFLICT_LABEL:=${first_label}-conflict}"
LABEL=$COMPOSE_CONFLICT_LABEL
RESULT=$(cat "$COMPOSE_RESULT_FILE")
BASE=$(jq -r '.base' <<< "$RESULT")
BRANCH=$(jq -r '.branch' <<< "$RESULT")

has_label() {
  gh pr view "$1" --repo "$REPO" --json labels --jq '.labels[].name' < /dev/null | grep -qx "$LABEL"
}
add_label() {
  # POST creates the label on first use; `gh pr edit --add-label` would not.
  gh api --silent -X POST "repos/$REPO/issues/$1/labels" -f "labels[]=$LABEL" < /dev/null
}
remove_label() {
  gh api --silent -X DELETE "repos/$REPO/issues/$1/labels/$LABEL" < /dev/null
}
marker() {
  echo "<!-- compose-next:${LABEL}:head=$1 -->"
}
already_notified() {
  gh api --paginate "repos/$REPO/issues/$1/comments" --jq '.[].body' < /dev/null | grep -qF "$(marker "$2")"
}
comment() {
  gh api --silent -X POST "repos/$REPO/issues/$1/comments" -f "body=$2" < /dev/null
}

# conflict_body <skipped-item-json> — the advice has to match the cause: a
# conflict with base clears by rebasing onto base; a conflict with a queued
# PR does not, and rebasing onto base would just hit the same conflict again.
conflict_body() {
  jq -r --arg base "$BASE" --arg branch "$BRANCH" '
    (.conflicts // []) as $c
    | "### Not on `\($branch)` — `\(.sha[0:7])` does not merge cleanly\n\n"
      + "`\($branch)` is recomputed as `\($base)` plus every open pull request carrying a composing label. "
      + "This one was skipped, so its changes are **not** there; the rest of the queue is unaffected.\n\n"
      + (if ($c | length) == 0 then
          "The merge failed without reporting a conflicting path (the head may not have been fetchable). Push again to retry."
        else
          ([$c[].with[]] | unique | map(select(. != $base))) as $prs
          | "Conflicting paths:\n"
            + ($c | map("\n- `\(.path)` — with " + (.with | map(if . == $base then "`\($base)`" else . end) | join(", "))) | add)
            + "\n\n"
            + (if ($prs | length) == 0 then
                "Rebase onto `\($base)` and push to retry."
              else
                "The numbered pull requests above are in the queue ahead of this one, so rebasing onto `\($base)` alone will not clear those conflicts — resolve against their branches, or wait for them to land, then rebase and push to retry."
              end)
        end)
      + "\n\nThe label is removed automatically once it merges."' <<< "$1"
}

failures=0
while IFS= read -r -u 3 item; do
  n=$(jq -r '.number' <<< "$item")
  if has_label "$n" 2>/dev/null; then
    if remove_label "$n"; then
      log "#$n: cleared $LABEL"
    else
      failures=$((failures + 1))
      warn "#$n: could not clear $LABEL; the next run retries"
    fi
  fi
done 3< <(jq -c '.included[]' <<< "$RESULT")

while IFS= read -r -u 3 item; do
  n=$(jq -r '.number' <<< "$item")
  sha=$(jq -r '.sha' <<< "$item")
  if ! has_label "$n" 2>/dev/null; then
    if add_label "$n"; then
      log "#$n: labelled $LABEL"
    else
      failures=$((failures + 1))
      warn "#$n: could not add $LABEL; the next run retries"
    fi
  fi
  if ! already_notified "$n" "$sha" 2>/dev/null; then
    body=$(printf '%s\n\n%s' "$(conflict_body "$item")" "$(marker "$sha")")
    if comment "$n" "$body"; then
      log "#$n: commented on ${sha:0:7}"
    else
      failures=$((failures + 1))
      warn "#$n: could not comment; the next run retries"
    fi
  fi
done 3< <(jq -c '.skipped[]' <<< "$RESULT")

if (( failures > 0 )); then
  warn "$failures pull request(s) could not be updated; the next run retries them"
  exit 1
fi
