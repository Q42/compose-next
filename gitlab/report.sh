#!/usr/bin/env bash
# report.sh — GitLab flow. Apply/clear the conflict label and notify on
# genuinely new conflicts, given compose.sh's JSON result.
#
# Runs after the branch is pushed; every call is best-effort and the next
# run retries whatever failed. Label and comment are checked independently.
# The notification marker keys on the MR's head SHA only. Held MRs get
# nothing: the red pipeline is already on them. See SPEC.md § Reporting.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

: "${COMPOSE_LABELS:=compose}"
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
  api GET "merge_requests/$1" < /dev/null | jq -e --arg l "$LABEL" '.labels | index($l) != null' >/dev/null
}
add_label() {
  api_json PUT "merge_requests/$1" "$(jq -nc --arg l "$LABEL" '{add_labels: $l}')" < /dev/null >/dev/null
}
remove_label() {
  api_json PUT "merge_requests/$1" "$(jq -nc --arg l "$LABEL" '{remove_labels: $l}')" < /dev/null >/dev/null
}
marker() {
  echo "<!-- compose-next:${LABEL}:head=$1 -->"
}
# One page, newest first: a comment this run might duplicate was written by
# a recent run, and MRs do not gain 100 notes between runs.
already_notified() {
  api GET "merge_requests/$1/notes?per_page=100&sort=desc" < /dev/null | jq -r '.[].body' | grep -qF "$(marker "$2")"
}
comment() {
  api_json POST "merge_requests/$1/notes" "$(jq -nc --arg b "$2" '{body: $b}')" < /dev/null >/dev/null
}

conflict_body() {
  jq -r --arg base "$BASE" --arg branch "$BRANCH" '
    (.conflicts // []) as $c
    | "### Not on `\($branch)` — `\(.sha[0:7])` does not merge cleanly\n\n"
      + "`\($branch)` is recomputed as `\($base)` plus every open merge request carrying a composing label. "
      + "This one was skipped, so its changes are **not** there; the rest of the queue is unaffected.\n\n"
      + (if ($c | length) == 0 then
          "The merge failed without reporting a conflicting path (the head may not have been fetchable). Push again to retry."
        else
          ([$c[].with[]] | unique | map(select(. != $base))) as $mrs
          | "Conflicting paths:\n"
            + ($c | map("\n- `\(.path)` — with " + (.with | map(if . == $base then "`\($base)`" else . end) | join(", "))) | add)
            + "\n\n"
            + (if ($mrs | length) == 0 then
                "Rebase onto `\($base)` and push to retry."
              else
                "The numbered merge requests above are in the queue ahead of this one, so rebasing onto `\($base)` alone will not clear those conflicts — resolve against their branches, or wait for them to land, then rebase and push to retry."
              end)
        end)
      + "\n\nThe label is removed automatically once it merges."' <<< "$1"
}

failures=0
while IFS= read -r -u 3 item; do
  n=$(jq -r '.number' <<< "$item")
  if has_label "$n" 2>/dev/null; then
    if remove_label "$n"; then
      log "!$n: cleared $LABEL"
    else
      failures=$((failures + 1))
      warn "!$n: could not clear $LABEL; the next run retries"
    fi
  fi
done 3< <(jq -c '.included[]' <<< "$RESULT")

while IFS= read -r -u 3 item; do
  n=$(jq -r '.number' <<< "$item")
  sha=$(jq -r '.sha' <<< "$item")
  if ! has_label "$n" 2>/dev/null; then
    if add_label "$n"; then
      log "!$n: labelled $LABEL"
    else
      failures=$((failures + 1))
      warn "!$n: could not add $LABEL; the next run retries"
    fi
  fi
  if ! already_notified "$n" "$sha" 2>/dev/null; then
    body=$(printf '%s\n\n%s' "$(conflict_body "$item")" "$(marker "$sha")")
    if comment "$n" "$body"; then
      log "!$n: commented on ${sha:0:7}"
    else
      failures=$((failures + 1))
      warn "!$n: could not comment; the next run retries"
    fi
  fi
done 3< <(jq -c '.skipped[]' <<< "$RESULT")

if (( failures > 0 )); then
  warn "$failures merge request(s) could not be updated; the next run retries them"
  exit 1
fi
