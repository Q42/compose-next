#!/usr/bin/env bash
# run.sh — what the GitLab component's job runs: compose, fall back to a
# mirror of base if composing itself crashed, print a summary, then report.
# The GitHub flow's equivalent is the step list in action.yml.
#
# Exit status is the compose/mirror outcome only: reporting failures are
# warnings (the next run retries them), never what fails the job.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${COMPOSE_RESULT_FILE:=${CI_PROJECT_DIR:-.}/compose-result.json}"
: "${COMPOSE_DRY_RUN:=false}"
: "${COMPOSE_REPORT:=true}"
export COMPOSE_RESULT_FILE

if bash "$SCRIPT_DIR/compose.sh"; then
  :
elif [[ "$COMPOSE_DRY_RUN" == "true" ]]; then
  exit 1
else
  echo "compose: composing failed; mirroring ${COMPOSE_BASE:-${CI_DEFAULT_BRANCH:-main}} so the branch still deploys" >&2
  bash "$SCRIPT_DIR/mirror.sh" || exit 1
fi

jq -r '
  "Composed \(.branch) from \(.base)@\(.base_sha[0:7])",
  (.included[] | "  included  !\(.number) (\(.sha[0:7])) \(.title)"),
  (.skipped[]  | "  skipped   !\(.number) (\(.sha[0:7])) \(.title) — "
    + (if (.conflicts | length) == 0 then "does not merge cleanly"
       else "conflicts on " + (.conflicts | map("\(.path) (with \(.with | join(", ")))") | join(", ")) end)),
  (.held[]     | "  held back !\(.number) (\(.sha[0:7])) \(.title) — pipeline \(if .status == "" then .state else .status end)"),
  (.included[] | select(.stale) | "  (!\(.number) is at its previously composed commit; newest \(.head[0:7]) pipeline \(.status // .head_state))"),
  (if .mirrored then "  composing failed — \(.branch) mirrors \(.base)"
   elif (.included | length) == 0 then
     (if .deleted then "  nothing labelled — \(.branch) deleted" else "  nothing merged — \(.branch) mirrors \(.base)" end)
   else empty end),
  (if .pushed then "  pushed \(.commit[0:7])"
   elif .changed then "  tree changed — not pushed (dry run or deleted)"
   else "  tree unchanged — nothing pushed" end)
' "$COMPOSE_RESULT_FILE"

if [[ "$COMPOSE_REPORT" == "true" && "$COMPOSE_DRY_RUN" != "true" ]] \
   && [[ "$(jq -r '.mirrored' "$COMPOSE_RESULT_FILE")" != "true" ]]; then
  bash "$SCRIPT_DIR/report.sh" || true
fi
