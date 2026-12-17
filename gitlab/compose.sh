#!/usr/bin/env bash
# compose.sh — GitLab flow. Recompute $COMPOSE_BRANCH as origin/$COMPOSE_BASE
# plus every open merge request carrying one of $COMPOSE_LABELS, merged in
# ascending iid order, and push the result when — and only when — its tree
# changed. Parallel to github/compose.sh; SPEC.md is the contract both keep.
#
# The branch is derived and disposable. COMPOSING ALWAYS SUCCEEDS: anything
# that goes wrong per MR affects that MR only; an empty queue composes to a
# mirror of base. The one fatal outcome is being unable to push the branch.
#
# Merges are real merges (--no-ff) in a scratch worktree, so stacked MRs merge
# as their difference. Only the resulting TREE is published, as one commit on
# the previous tip with no link to any MR commit.
#
# Unlike the GitHub flow, CI configuration is NOT restored from base: a
# pipeline on the composed branch runs that branch's own .gitlab-ci.yml,
# which can `include:` files from anywhere in the tree, so there is no single
# path to restore. Labelling an MR means trusting its CI changes — the same
# trust an MR pipeline already extends to it. (SPEC.md § Forge differences.)
#
# Needs git, jq, curl; CI_API_V4_URL, CI_PROJECT_ID, COMPOSE_TOKEN (api scope)
# and COMPOSE_PUSH_URL (remote URL carrying a write_repository token).
# Writes a JSON result to $COMPOSE_RESULT_FILE; stdout stays empty.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

: "${COMPOSE_LABELS:=compose}"
: "${COMPOSE_BRANCH:=compose}"
: "${COMPOSE_BASE:=${CI_DEFAULT_BRANCH:-main}}"
: "${COMPOSE_INCLUDE_FORKS:=false}"
: "${COMPOSE_GENERATED_PATHS:=}"
: "${COMPOSE_MERGE_DRIVERS:=}"
: "${COMPOSE_CHECKS:=ignore}"
: "${COMPOSE_PIPELINE_WAIT:=120}"
: "${COMPOSE_EMPTY_QUEUE:=mirror}"
: "${COMPOSE_DRY_RUN:=false}"
: "${COMPOSE_RESULT_FILE:=compose-result.json}"
: "${CI_PROJECT_ID:?CI_PROJECT_ID must be set}"
BASE=$COMPOSE_BASE
BRANCH=$COMPOSE_BRANCH
RESULT_FILE=$(abspath "$COMPOSE_RESULT_FILE")
case "$COMPOSE_CHECKS" in
  ignore|hold-failed|require-passed) ;;
  *) err "checks must be one of ignore, hold-failed, require-passed (got '$COMPOSE_CHECKS')"; exit 1 ;;
esac

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"

fetch_refs "$BASE" "$BRANCH"
base_sha=$(rev "refs/remotes/origin/$BASE")
if [[ -z $base_sha ]]; then
  err "origin/$BASE not found"
  exit 1
fi
tip=$(rev "refs/remotes/origin/$BRANCH")
tip_tree=""
if [[ -n $tip ]]; then
  tip_tree=$(git rev-parse "$tip^{tree}")
fi

TMP=$(mktemp -d)
WT="$TMP/worktree"
git worktree add -q --detach "$WT" "$base_sha"
cleanup() {
  git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT
: > "$TMP/included.jsonl"
: > "$TMP/skipped.jsonl"
: > "$TMP/held.jsonl"

# What the previous composition merged, from the tip's commit message
# trailers (`Composed: !<n> <sha>[ since <commit>]`). The memory that lets
# `checks: require-passed` keep an MR on the branch at its last green commit
# while a newer one is still in the pipeline. In the message, not the tree,
# so an empty queue is still byte-identical to base.
: > "$TMP/previous"
if [[ -n $tip ]]; then
  git log -1 --format=%B "$tip" \
    | sed -n -E 's/^Composed: !([0-9]+) ([0-9a-f]{40})( since ([0-9a-f]{40}))?$/\1 \2 \4/p' \
    | awk -v tip="$tip" '{ print $1, $2, ($3 == "" ? tip : $3) }' > "$TMP/previous"
fi
previous_sha()   { awk -v n="$1" '$1 == n { print $2 }' "$TMP/previous"; }
previous_since() { awk -v n="$1" '$1 == n { print $3 }' "$TMP/previous"; }

# Paths whose conflicts are resolved to base's copy rather than skipping the
# MR: the caller's declaration that the file is fully derived from sources in
# the same tree AND rebuilt by whatever builds the composed branch.
AUTO_PATHS=()
while IFS= read -r p; do
  p="${p#"${p%%[![:space:]]*}"}"
  p="${p%"${p##*[![:space:]]}"}"
  p=${p%/}
  if [[ -n $p ]]; then
    AUTO_PATHS+=("$p")
  fi
done <<< "${COMPOSE_GENERATED_PATHS//,/$'\n'}"

is_auto_resolved() {
  local path=$1 g
  for g in ${AUTO_PATHS[@]+"${AUTO_PATHS[@]}"}; do
    if [[ "$path" == "$g" || "$path" == "$g"/* ]]; then
      return 0
    fi
  done
  return 1
}

# ---------------------------------------------------------------------------
# Merge drivers: `<pattern> <driver>` per line of COMPOSE_MERGE_DRIVERS, with
# gitattributes pattern syntax. union and sorted-union are real git merge
# drivers; base, lockfile-* and custom:<path> are resolvers that run AFTER the
# merge stopped with conflicts, on the worktree where everything else is
# already merged. Rules go into info/attributes, never the tree; driver
# scripts come from this repository; a custom resolver is read from BASE's
# tree before any MR is merged.
# ---------------------------------------------------------------------------
DRIVERS="$(cd "$SCRIPT_DIR/../drivers" && pwd)"
export COMPOSE_BASE_SHA=$base_sha
ATTRIBUTES=$(git -C "$WT" rev-parse --git-path info/attributes)
mkdir -p "$(dirname "$ATTRIBUTES")" "$TMP/custom"
: > "$ATTRIBUTES"
git -C "$WT" config merge.sorted-union.name "union, sorted"
git -C "$WT" config merge.sorted-union.driver "bash '$DRIVERS/sorted-union' %O %A %B"
custom_count=0
while IFS= read -r rule; do
  rule="${rule%%#*}"
  rule="${rule#"${rule%%[![:space:]]*}"}"
  rule="${rule%"${rule##*[![:space:]]}"}"
  if [[ -z $rule ]]; then
    continue
  fi
  pattern=${rule%%[[:space:]]*}
  driver=${rule##*[[:space:]]}
  case "$driver" in
    union|sorted-union)
      echo "$pattern merge=$driver" >> "$ATTRIBUTES" ;;
    base|lockfile-npm|lockfile-pnpm|lockfile-yarn)
      echo "$pattern compose-resolver=$driver" >> "$ATTRIBUTES" ;;
    custom:*)
      custom_count=$((custom_count + 1))
      script="$TMP/custom/$custom_count"
      if ! git show "$base_sha:${driver#custom:}" > "$script" 2>/dev/null; then
        err "merge driver '$driver': ${driver#custom:} not found on $BASE"
        exit 1
      fi
      chmod +x "$script"
      echo "$pattern compose-resolver=custom-$custom_count" >> "$ATTRIBUTES" ;;
    *)
      err "merge driver '$driver' for '$pattern' is not one of union, sorted-union, base, lockfile-npm, lockfile-pnpm, lockfile-yarn, custom:<path>"
      exit 1 ;;
  esac
done <<< "${COMPOSE_MERGE_DRIVERS:-}"

resolver_for() {
  local value
  value=$(git check-attr compose-resolver -- "$1" | sed 's/^.*: compose-resolver: //')
  case "$value" in
    unspecified|unset|"") echo "" ;;
    *) echo "$value" ;;
  esac
}

# ---------------------------------------------------------------------------
# The queue: open MRs carrying ANY of the labels, oldest first. One query per
# label, unioned: GitLab reads `labels=a,b` as AND. A fork MR is one whose
# source project is not this one.
# ---------------------------------------------------------------------------
list_label() {
  api_all merge_requests "state=opened&scope=all&labels=$(jq -rn --arg l "$1" '$l | @uri')"
}

queue='[]'
while IFS= read -r label; do
  label="${label#"${label%%[![:space:]]*}"}"
  label="${label%"${label##*[![:space:]]}"}"
  if [[ -z $label ]]; then
    continue
  fi
  if out=$(retry 3 list_label "$label" < /dev/null); then
    queue=$(jq -c --argjson new "$out" '. + $new' <<< "$queue")
  else
    warn "could not list MRs labelled '$label'; composing without them"
  fi
done <<< "${COMPOSE_LABELS//,/$'\n'}"

forks=false
if [[ $COMPOSE_INCLUDE_FORKS == "true" ]]; then
  forks=true
fi
queue=$(jq -c --argjson project "$CI_PROJECT_ID" '
  [.[] | {number: .iid, sha: .sha, title: .title, url: .web_url,
          fork: ((.source_project_id // $project) != $project)}]
  | unique_by(.number) | sort_by(.number)' <<< "$queue")
excluded=$(jq -r --argjson forks "$forks" \
  '[.[] | select(($forks | not) and .fork) | .number] | map("!\(.)") | join(", ")' <<< "$queue")
if [[ -n $excluded ]]; then
  log "ignoring fork MRs $excluded (include-forks is false)"
fi
queue=$(jq -c --argjson forks "$forks" '[.[] | select($forks or (.fork | not))]' <<< "$queue")
log "queue: $(jq -r 'map("!\(.number)") | join(", ") | if . == "" then "empty" else . end' <<< "$queue")"

# ---------------------------------------------------------------------------
# The head pipeline, read from the result the MR's own pipeline already
# produced — nothing is built twice. check_state prints one of
#   passed   pipeline status `success`
#   failed   `failed`
#   pending  anything else that exists (running, manual, canceled, …)
#   unknown  no pipeline for the head SHA, or the API could not be read
# Matched on SHA: right after a push the newest pipeline can belong to the
# previous commit.
#
# `checks: hold-failed` holds back only `failed`; `require-passed` composes
# only `passed` and keeps a not-yet-green MR at its previously composed
# commit instead of undeploying it (see the merge loop).
#
# A reconcile requested from an MR pipeline arrives while that pipeline is
# still `running`: the request job is part of it. So when the MR named in
# COMPOSE_RECONCILE_REASON is still pending, wait a little for it to finish
# rather than composing its previous commit and leaving the new one for the
# schedule. Held MRs get no label and no comment: the pipeline is on the MR.
# ---------------------------------------------------------------------------
check_state() { # <iid> <sha>
  local pipelines status
  if ! pipelines=$(api_all "merge_requests/$1/pipelines" < /dev/null 2>/dev/null); then
    echo unknown
    return 0
  fi
  status=$(jq -r --arg sha "$2" '[.[] | select(.sha == $sha)][0].status // ""' <<< "$pipelines")
  case "$status" in
    success) echo passed ;;
    failed) echo failed ;;
    "") echo unknown ;;
    *) echo pending ;;
  esac
  echo "$status"
}

# ---------------------------------------------------------------------------
# Merge the queue in the worktree.
# ---------------------------------------------------------------------------
cd "$WT"
included_numbers=()

reset_tree() {
  git merge --abort >/dev/null 2>&1 || true
  git reset -q --hard HEAD
  git clean -fdq
}

unmerged_paths() {
  git ls-files -u | cut -f2 | sort -u
}

# Resolve a conflicted merge IF every conflicting path has a way out: a
# generated path or a resolver from the merge-driver rules. Returns 1 if
# anything else conflicts or a resolver fails; the MR is then skipped.
resolve_conflicts() {
  local -a unmerged=()
  while IFS= read -r p; do unmerged+=("$p"); done < <(unmerged_paths)
  if [[ ${#unmerged[@]} -eq 0 ]]; then
    return 1
  fi
  local p g resolver
  for p in "${unmerged[@]}"; do
    if ! is_auto_resolved "$p" && [[ -z "$(resolver_for "$p")" ]]; then
      return 1
    fi
  done
  for g in ${AUTO_PATHS[@]+"${AUTO_PATHS[@]}"}; do
    for p in "${unmerged[@]}"; do
      if [[ "$p" == "$g" || "$p" == "$g"/* ]]; then
        git rm -rfq --ignore-unmatch -- "$g"
        if git rev-parse -q --verify "$base_sha:$g" >/dev/null 2>&1; then
          git checkout -q "$base_sha" -- "$g"
        fi
        break
      fi
    done
  done
  for p in "${unmerged[@]}"; do
    if is_auto_resolved "$p"; then
      continue
    fi
    resolver=$(resolver_for "$p")
    case "$resolver" in
      base)
        if git rev-parse -q --verify "$base_sha:$p" >/dev/null 2>&1; then
          git checkout -q "$base_sha" -- "$p"
        else
          git rm -q -- "$p"
        fi ;;
      custom-*)
        bash "$TMP/custom/${resolver#custom-}" "$p" || return 1
        git add -- "$p" ;;
      *)
        bash "$DRIVERS/resolve-$resolver" "$p" || return 1
        git add -- "$p" ;;
    esac
    log "resolved $p with $resolver"
  done
  [[ -z "$(git ls-files -u)" ]] || return 1
}

merge_mr() {
  local n=$1 head=$2
  if git merge -q --no-ff --no-edit -m "Compose !$n" "$head" >&2; then
    return 0
  fi
  if resolve_conflicts; then
    git commit -q --no-edit >&2
    return 0
  fi
  return 1
}

# conflict_details — while the failed merge is still in the index. Names
# "!<n>" for every queue MR merged ahead that also changed the path, or the
# base branch when none did.
conflict_details() {
  local p n items="" with
  local -a paths=() culprits=()
  while IFS= read -r p; do paths+=("$p"); done < <(unmerged_paths)
  for p in ${paths[@]+"${paths[@]}"}; do
    if is_auto_resolved "$p"; then
      continue
    fi
    culprits=()
    for n in ${included_numbers[@]+"${included_numbers[@]}"}; do
      if grep -qxF "$p" "$TMP/files-$n" 2>/dev/null; then
        culprits+=("!$n")
      fi
    done
    if [[ ${#culprits[@]} -eq 0 ]]; then
      culprits=("$BASE")
    fi
    with=$(printf '%s\n' "${culprits[@]}" | jq -R . | jq -sc .)
    items+=$(jq -nc --arg path "$p" --argjson with "$with" '{path: $path, with: $with}')$'\n'
  done
  if [[ -z $items ]]; then
    echo '[]'
  else
    printf '%s' "$items" | jq -sc .
  fi
}

while IFS= read -r -u 3 item; do
  n=$(jq -r '.number' <<< "$item")
  sha=$(jq -r '.sha' <<< "$item")
  stale=false
  head_state=""
  status=""

  if [[ $COMPOSE_CHECKS != "ignore" ]]; then
    state_out=$(check_state "$n" "$sha")
    state=$(head -n 1 <<< "$state_out")
    status=$(tail -n +2 <<< "$state_out")
    if [[ $state == "pending" && "${COMPOSE_RECONCILE_REASON:-}" == "!$n" ]]; then
      waited=0
      while [[ $state == "pending" ]] && (( waited < COMPOSE_PIPELINE_WAIT )); do
        sleep 5
        waited=$((waited + 5))
        state_out=$(check_state "$n" "$sha")
        state=$(head -n 1 <<< "$state_out")
        status=$(tail -n +2 <<< "$state_out")
      done
      log "!$n: requested this reconcile; waited ${waited}s for its pipeline (${status:-none})"
    fi
    hold=false
    case "$COMPOSE_CHECKS" in
      hold-failed)    [[ $state == "failed" ]] && hold=true ;;
      require-passed) [[ $state != "passed" ]] && hold=true ;;
    esac
    if [[ $hold == true ]]; then
      prev=$(previous_sha "$n")
      if [[ $COMPOSE_CHECKS == "require-passed" && "$prev" == "$sha" ]]; then
        log "!$n: pipeline $state on ${sha:0:7}, but it was composed last time; keeping it"
      elif [[ $COMPOSE_CHECKS == "require-passed" && -n $prev ]]; then
        log "!$n: pipeline $state on ${sha:0:7}; composing ${prev:0:7} (previously composed) instead"
        stale=true
        head_state=$state
        head_sha=$sha
        sha=$prev
      else
        log "!$n: pipeline $state on ${sha:0:7}; holding it back"
        jq -c --arg state "$state" --arg status "$status" \
          '{number, sha, title, url, state: $state, status: $status}' <<< "$item" >> "$TMP/held.jsonl"
        continue
      fi
    fi
  fi

  # GitLab exposes every MR's head under refs/merge-requests/<iid>/head in
  # the target project, forks included. Forced: the local ref survives
  # between runs and the MR may have been rebased since. A previously
  # composed commit is fetched by SHA; if it is no longer reachable after a
  # force-push the MR is held rather than skipped.
  if [[ $stale == true ]]; then
    if ! retry 2 git fetch -q origin "+$sha:refs/compose/$n" < /dev/null; then
      log "!$n: previously composed ${sha:0:7} is no longer fetchable; holding it back"
      jq -c --arg state "$head_state" --arg status "$status" \
        '{number, sha, title, url, state: $state, status: $status}' <<< "$item" >> "$TMP/held.jsonl"
      continue
    fi
  elif ! retry 2 git fetch -q origin "+refs/merge-requests/$n/head:refs/compose/$n" < /dev/null; then
    log "!$n: cannot fetch refs/merge-requests/$n/head; skipping"
    jq -c '{number, sha, title, url, conflicts: []}' <<< "$item" >> "$TMP/skipped.jsonl"
    continue
  fi
  head=$(rev "refs/compose/$n")
  if [[ -z $head ]]; then
    head=$sha
  fi

  if merge_mr "$n" "$head"; then
    base=$(git merge-base "$base_sha" "$head" 2>/dev/null || echo "$base_sha")
    git diff --name-only "$base" "$head" > "$TMP/files-$n"
    included_numbers+=("$n")
    since=""
    if [[ "$(previous_sha "$n")" == "$head" ]]; then
      since=$(previous_since "$n")
    fi
    jq -c --arg sha "$head" --arg since "$since" --argjson stale "$stale" \
      --arg head_sha "${head_sha:-}" --arg head_state "$head_state" --arg status "$status" \
      '{number, sha: $sha, title, url}
       + (if $since != "" then {since: $since} else {} end)
       + (if $stale then {stale: true, head: $head_sha, head_state: $head_state, status: $status} else {} end)' \
      <<< "$item" >> "$TMP/included.jsonl"
    log "!$n: merged ($(wc -l < "$TMP/files-$n" | tr -d ' ') files)"
  else
    conflicts=$(conflict_details)
    reset_tree
    jq -c --arg sha "$head" --argjson conflicts "$conflicts" \
      '{number, sha: $sha, title, url, conflicts: $conflicts}' <<< "$item" >> "$TMP/skipped.jsonl"
    log "!$n: does not merge cleanly ($(jq -r 'map(.path) | join(", ") | if . == "" then "no conflicting path reported" else . end' <<< "$conflicts")); skipping"
  fi
done 3< <(jq -c '.[]' <<< "$queue")

tree=$(git write-tree)

# ---------------------------------------------------------------------------
# Publish.
# ---------------------------------------------------------------------------
commit_message() {
  local headline="compose: $BASE@${base_sha:0:7}"
  if [[ -s "$TMP/included.jsonl" ]]; then
    echo "$headline + $(jq -r '"!\(.number)"' "$TMP/included.jsonl" | paste -sd+ - | sed 's/+/ + /g')"
  else
    echo "$headline (no merge requests labelled)"
  fi
  echo
  echo "base: $BASE@$base_sha"
  if jq -e 'select((.since // "") == "" and (.stale | not))' "$TMP/included.jsonl" >/dev/null 2>&1; then
    echo "included (new or updated):"
    jq -r 'select((.since // "") == "" and (.stale | not)) | "  - !\(.number) \(.title) (\(.sha[0:7]))"' "$TMP/included.jsonl"
  fi
  if jq -e 'select((.since // "") != "" and (.stale | not))' "$TMP/included.jsonl" >/dev/null 2>&1; then
    echo "included (unchanged):"
    jq -r 'select((.since // "") != "" and (.stale | not)) | "  - !\(.number) \(.title) (\(.sha[0:7])) — since \(.since[0:7])"' "$TMP/included.jsonl"
  fi
  if jq -e 'select(.stale)' "$TMP/included.jsonl" >/dev/null 2>&1; then
    echo "included (previously composed commit; newest not green yet):"
    jq -r 'select(.stale) | "  - !\(.number) \(.title) (\(.sha[0:7])) — newest \(.head[0:7]) pipeline \(.status // .head_state)"' "$TMP/included.jsonl"
  fi
  if [[ -s "$TMP/skipped.jsonl" ]]; then
    echo "skipped (does not merge cleanly):"
    jq -r '"  - !\(.number) \(.title) (\(.sha[0:7])) — " + (if (.conflicts | length) == 0 then "does not merge cleanly" else "conflicts on " + (.conflicts | map("\(.path) (with \(.with | join(", ")))") | join(", ")) end)' "$TMP/skipped.jsonl"
  fi
  if [[ -s "$TMP/held.jsonl" ]]; then
    echo "held back (pipeline not passed):"
    jq -r '"  - !\(.number) \(.title) (\(.sha[0:7])) — pipeline \(if .status == "" then .state else .status end)"' "$TMP/held.jsonl"
  fi
  if [[ -n ${CI_PIPELINE_ID:-} ]]; then
    echo
    echo "recomputed by pipeline ${CI_PIPELINE_ID} (${CI_PIPELINE_SOURCE:-unknown source})"
  fi
  # Machine-readable trailers: what the next run reads back as "previous".
  if [[ -s "$TMP/included.jsonl" ]]; then
    echo
    jq -r '"Composed: !\(.number) \(.sha)" + (if (.since // "") != "" then " since \(.since)" else "" end)' "$TMP/included.jsonl"
  fi
}

write_result() { # <changed> <pushed> <deleted> <commit>
  jq -n \
    --arg branch "$BRANCH" --arg base "$BASE" --arg base_sha "$base_sha" \
    --arg tree "$tree" --arg commit "$4" \
    --argjson changed "$1" --argjson pushed "$2" --argjson deleted "$3" \
    --slurpfile included "$TMP/included.jsonl" \
    --slurpfile skipped "$TMP/skipped.jsonl" \
    --slurpfile held "$TMP/held.jsonl" \
    '{branch: $branch, base: $base, base_sha: $base_sha, tree: $tree, commit: $commit,
      changed: $changed, pushed: $pushed, deleted: $deleted, mirrored: false,
      included: $included, skipped: $skipped, held: $held}' > "$RESULT_FILE"
}

if [[ ${#included_numbers[@]} -eq 0 && $COMPOSE_EMPTY_QUEUE == "delete" ]]; then
  if [[ -z $tip ]]; then
    log "nothing to compose and $BRANCH does not exist — nothing to do"
    write_result false false false ""
  elif [[ $COMPOSE_DRY_RUN == "true" ]]; then
    log "nothing to compose — would delete $BRANCH (dry run)"
    write_result true false false ""
  else
    if ! delete_branch "$BRANCH"; then
      err "could not delete $BRANCH"
      exit 1
    fi
    log "nothing to compose — deleted $BRANCH"
    write_result true false true ""
  fi
  exit 0
fi

if [[ ${#included_numbers[@]} -eq 0 ]]; then
  log "nothing merged — $BRANCH mirrors $BASE"
fi

if [[ "$tree" == "$tip_tree" ]]; then
  log "composed tree ${tree:0:7} is already on $BRANCH — nothing to do"
  write_result false false false "$tip"
  exit 0
fi

parent=$(choose_parent "$base_sha" "$tip")
commit=$(git commit-tree "$tree" -p "$parent" -m "$(commit_message)")

if [[ $COMPOSE_DRY_RUN == "true" ]]; then
  log "composed tree ${tree:0:7} differs from $BRANCH — not pushing (dry run)"
  write_result true false false "$commit"
  exit 0
fi

if ! push_branch "$BRANCH" "$commit" "$tip"; then
  err "could not push the composed $BRANCH branch"
  exit 1
fi
log "pushed ${commit:0:7} to $BRANCH"
write_result true true false "$commit"
