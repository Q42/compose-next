#!/usr/bin/env bash
# compose.sh — recompute $COMPOSE_BRANCH as origin/$COMPOSE_BASE plus every open
# pull request carrying one of $COMPOSE_LABELS, merged in ascending PR-number
# order, and push the result when — and only when — its tree changed.
#
# The branch is derived and disposable. Nothing is replayed when a PR is
# unlabelled, closed or merged: the next listing no longer returns it, the
# composed tree no longer contains it, and whatever deploys from the branch
# puts things back to what the remaining queue says.
#
# COMPOSING ALWAYS SUCCEEDS. Everything that can go wrong per PR — a conflict,
# a head that cannot be fetched, failing checks (opt-in) — affects that PR only:
# it is recorded as skipped or held and the rest of the queue composes without
# it. An empty queue composes to a mirror of the base branch, which is a
# perfectly deployable result. The one fatal outcome is being unable to push
# the composed branch at all, because deploying a stale one would ship content
# nobody asked for.
#
# Merges are REAL merges (--no-ff) in a scratch worktree, so a PR stacked on
# another queued PR merges as just the difference between them — git finds the
# right merge base itself. Only the resulting TREE is published, as one commit
# with no link to any PR commit, so the branch never carries PR history.
#
# The published tree always carries the base branch's .github/workflows: a
# labelled PR can change what the composed branch builds, never what the
# workflows that build it do. (It is also what lets GITHUB_TOKEN push it.)
#
# Writes a JSON result to $COMPOSE_RESULT_FILE; stdout stays empty (git chatter
# goes to stderr) so callers rely on the file alone.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

REPO="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY must be set}"
: "${COMPOSE_LABELS:=compose}"
: "${COMPOSE_BRANCH:=compose}"
: "${COMPOSE_BASE:=main}"
: "${COMPOSE_INCLUDE_FORKS:=false}"
: "${COMPOSE_GENERATED_PATHS:=}"
: "${COMPOSE_MERGE_DRIVERS:=}"
: "${COMPOSE_CHECKS:=ignore}"
: "${COMPOSE_IGNORED_CHECKS:=}"
: "${COMPOSE_EMPTY_QUEUE:=mirror}"
: "${COMPOSE_DRY_RUN:=false}"
: "${COMPOSE_RESULT_FILE:=compose-result.json}"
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
# trailers (`Composed: #<n> <sha>[ since <commit>]`). This is the memory that
# lets `checks: require-passed` keep a PR on the branch at its last green
# commit while a newer one is still being checked, instead of undeploying
# it on every push. Kept in the message, not the tree, so an empty queue is
# still byte-identical to base and nothing extra ever lands anywhere.
: > "$TMP/previous"
if [[ -n $tip ]]; then
  git log -1 --format=%B "$tip" \
    | sed -n -E 's/^Composed: #([0-9]+) ([0-9a-f]{40})( since ([0-9a-f]{40}))?$/\1 \2 \4/p' \
    | awk -v tip="$tip" '{ print $1, $2, ($3 == "" ? tip : $3) }' > "$TMP/previous"
fi
previous_sha()   { awk -v n="$1" '$1 == n { print $2 }' "$TMP/previous"; }
previous_since() { awk -v n="$1" '$1 == n { print $3 }' "$TMP/previous"; }

# Paths whose conflicts are resolved to base's copy rather than skipping the
# PR. .github/workflows is always on the list: it is replaced wholesale below
# anyway. Everything else is the caller's declaration that the file is fully
# derived from sources in the same tree AND rebuilt by whatever builds the
# composed branch — otherwise taking base's copy silently ships a stale file.
AUTO_PATHS=(".github/workflows")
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
  for g in "${AUTO_PATHS[@]}"; do
    if [[ "$path" == "$g" || "$path" == "$g"/* ]]; then
      return 0
    fi
  done
  return 1
}

# ---------------------------------------------------------------------------
# Merge drivers: `<pattern> <driver>` per line of COMPOSE_MERGE_DRIVERS, with
# gitattributes pattern syntax. Two mechanisms behind one input:
#
#   union, sorted-union   real git merge drivers (textual, during the merge)
#   base, lockfile-*,     resolvers, run AFTER the merge stopped with
#   custom:<path>         conflicts, on the worktree where everything else is
#                         already merged — a lockfile tool needs the merged
#                         package.json next to it, and git invokes merge
#                         drivers on temp files before the worktree is updated.
#
# Rules go into the repository's info/attributes, never the tree, so a
# labelled PR cannot add a rule that waves its own conflicts through. Driver
# scripts come from this action; a custom resolver is read from BASE's tree
# before any PR is merged, for the same reason.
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

# resolver_for <path> — the resolver name for a path, or "" when none applies.
resolver_for() {
  local value
  value=$(git check-attr compose-resolver -- "$1" | sed 's/^.*: compose-resolver: //')
  case "$value" in
    unspecified|unset|"") echo "" ;;
    *) echo "$value" ;;
  esac
}

# ---------------------------------------------------------------------------
# The queue: open PRs carrying ANY of the labels, oldest first.
#
# Ascending PR number rather than the API's order: composition order decides
# which of two clashing PRs lands and which is reported, so it has to be
# stable and obvious. Oldest-first means a long-lived PR is not displaced by
# a newcomer. A listing that fails is not worth failing over — an empty queue
# composes to a mirror of base, and the next run recomposes with the full
# queue.
# ---------------------------------------------------------------------------
list_label() {
  gh pr list --repo "$REPO" --state open --label "$1" --limit 100 \
    --json number,headRefOid,isCrossRepository,title,url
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
    warn "could not list PRs labelled '$label'; composing without them"
  fi
done <<< "${COMPOSE_LABELS//,/$'\n'}"

forks=false
if [[ $COMPOSE_INCLUDE_FORKS == "true" ]]; then
  forks=true
fi
excluded=$(jq -r --argjson forks "$forks" \
  '[.[] | select(($forks | not) and .isCrossRepository) | .number] | unique | map("#\(.)") | join(", ")' <<< "$queue")
if [[ -n $excluded ]]; then
  log "ignoring fork PRs $excluded (include-forks is false)"
fi
queue=$(jq -c --argjson forks "$forks" \
  '[.[] | select($forks or (.isCrossRepository | not))] | unique_by(.number) | sort_by(.number)' <<< "$queue")
log "queue: $(jq -r 'map("#\(.number)") | join(", ") | if . == "" then "empty" else . end' <<< "$queue")"

# ---------------------------------------------------------------------------
# Checks on the head commit, read from results the PR's own checks already
# produced — nothing is built twice. check_state prints one of
#   passed   every check run and commit status succeeded (neutral/skipped ok)
#   failed   a check run concluded `failure`, or a status is failure/error
#   pending  something has not concluded yet, or concluded cancelled/stale/…
#   unknown  no checks at all, or the API could not be read
# followed by the names of the checks that are not passed, one per line.
#
# `checks: hold-failed` holds back only `failed`: pending has not said
# anything, and treating "not success" as broken would drop a PR on every
# push and re-add it minutes later. `checks: require-passed` composes only
# `passed`, and avoids that flapping differently: a PR whose newest commit
# is not green yet stays on the branch at the commit composed last time.
# Held PRs get no label and no comment: the check is already on the PR.
# ---------------------------------------------------------------------------
check_state() {
  local sha=$1 runs statuses ignored
  ignored=$(jq -cn --arg s "$COMPOSE_IGNORED_CHECKS" \
    '$s | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(. != ""))')
  runs=$(gh api "repos/$REPO/commits/$sha/check-runs?per_page=100" \
    --jq '[.check_runs[] | {name, status, conclusion}]' < /dev/null 2>/dev/null || echo null)
  statuses=$(gh api "repos/$REPO/commits/$sha/status" \
    --jq '[.statuses[] | {name: .context, status: "completed",
           conclusion: (if .state == "success" then "success" elif .state == "pending" then null else "failure" end)}]' \
    < /dev/null 2>/dev/null || echo null)
  jq -rn --argjson runs "$runs" --argjson statuses "$statuses" --argjson ignored "$ignored" '
    def ok: .conclusion == "success" or .conclusion == "neutral" or .conclusion == "skipped";
    if $runs == null and $statuses == null then "unknown"
    else
      ((($runs // []) + ($statuses // [])) | map(select(.name as $n | $ignored | index($n) | not))) as $all
      | (if any($all[]; .conclusion == "failure") then "failed"
         elif ($all | length) == 0 then "unknown"
         elif all($all[]; .status == "completed" and ok) then "passed"
         else "pending" end),
        ($all[] | select(ok | not) | .name)
    end'
}

# ---------------------------------------------------------------------------
# Merge the queue in the worktree.
# ---------------------------------------------------------------------------
cd "$WT"
included_numbers=()

# Recover from a half-applied merge: abort if there is one, then drop
# everything a conflicted merge leaves behind, which would otherwise make
# the NEXT PR's merge fail with "untracked working tree file would be
# overwritten".
reset_tree() {
  git merge --abort >/dev/null 2>&1 || true
  git reset -q --hard HEAD
  git clean -fdq
}

unmerged_paths() {
  git ls-files -u | cut -f2 | sort -u
}

# Resolve a conflicted merge IF every conflicting path has a way out: a
# generated path (whole declared path back to base's copy, so a derived pair
# stays consistent) or a resolver from the merge-driver rules. Returns 1 if
# anything else conflicts or a resolver fails; the PR is then skipped and the
# remaining conflict reported as usual.
resolve_conflicts() {
  local -a unmerged=()
  while IFS= read -r p; do unmerged+=("$p"); done < <(unmerged_paths)
  if [[ ${#unmerged[@]} -eq 0 ]]; then
    return 1 # the merge failed for a reason other than a conflict
  fi
  local p g resolver
  for p in "${unmerged[@]}"; do
    if ! is_auto_resolved "$p" && [[ -z "$(resolver_for "$p")" ]]; then
      return 1
    fi
  done
  for g in "${AUTO_PATHS[@]}"; do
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

merge_pr() {
  local n=$1 head=$2
  if git merge -q --no-ff --no-edit -m "Compose #$n" "$head" >&2; then
    return 0
  fi
  if resolve_conflicts; then
    git commit -q --no-edit >&2
    return 0
  fi
  return 1
}

# conflict_details — call while the failed merge is still in the index, BEFORE
# reset_tree. One entry per conflicted path, naming "#<n>" for every queue PR
# merged ahead of it that also changed the path, or the base branch when none
# did (the PR is simply stale). That is what lets the notice say more than
# "rebase": a conflict with another queued PR does not clear by rebasing onto
# base.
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
        culprits+=("#$n")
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
  sha=$(jq -r '.headRefOid' <<< "$item")
  stale=false
  head_state=""
  checks='[]'

  if [[ $COMPOSE_CHECKS != "ignore" ]]; then
    state_out=$(check_state "$sha")
    state=$(head -n 1 <<< "$state_out")
    checks=$(tail -n +2 <<< "$state_out" | jq -R . | jq -sc 'map(select(. != ""))')
    hold=false
    case "$COMPOSE_CHECKS" in
      hold-failed)    [[ $state == "failed" ]] && hold=true ;;
      require-passed) [[ $state != "passed" ]] && hold=true ;;
    esac
    if [[ $hold == true ]]; then
      prev=$(previous_sha "$n")
      if [[ $COMPOSE_CHECKS == "require-passed" && "$prev" == "$sha" ]]; then
        # The same commit composed last time; its checks were re-run or are
        # being re-run. Keeping it is the no-flapping rule applied to itself.
        log "#$n: checks $state on ${sha:0:7}, but it was composed last time; keeping it"
      elif [[ $COMPOSE_CHECKS == "require-passed" && -n $prev ]]; then
        log "#$n: checks $state on ${sha:0:7}; composing ${prev:0:7} (previously composed) instead"
        stale=true
        head_state=$state
        head_sha=$sha
        sha=$prev
      else
        log "#$n: checks $state on ${sha:0:7}; holding it back"
        jq -c --arg state "$state" --argjson checks "$checks" \
          '{number, sha: .headRefOid, title, url, state: $state, checks: $checks}' <<< "$item" >> "$TMP/held.jsonl"
        continue
      fi
    fi
  fi

  # GitHub exposes every PR's head under refs/pull/<n>/head in the base
  # repository, forks included. Forced: the local ref survives between runs
  # on a reused checkout and the PR may have been rebased since. A previously
  # composed commit is fetched by SHA; if the PR was force-pushed since it
  # may no longer be reachable, which holds the PR rather than skipping it.
  if [[ $stale == true ]]; then
    if ! retry 2 git fetch -q origin "+$sha:refs/compose/$n" < /dev/null; then
      log "#$n: previously composed ${sha:0:7} is no longer fetchable; holding it back"
      jq -c --arg state "$head_state" --argjson checks "$checks" \
        '{number, sha: .headRefOid, title, url, state: $state, checks: $checks}' <<< "$item" >> "$TMP/held.jsonl"
      continue
    fi
  elif ! retry 2 git fetch -q origin "+refs/pull/$n/head:refs/compose/$n" < /dev/null; then
    log "#$n: cannot fetch refs/pull/$n/head; skipping"
    jq -c '{number, sha: .headRefOid, title, url, conflicts: []}' <<< "$item" >> "$TMP/skipped.jsonl"
    continue
  fi
  # What actually got merged, in case the PR was pushed to since the listing.
  head=$(rev "refs/compose/$n")
  if [[ -z $head ]]; then
    head=$sha
  fi

  if merge_pr "$n" "$head"; then
    # What this PR changed, for attributing a later PR's conflicts to it.
    base=$(git merge-base "$base_sha" "$head" 2>/dev/null || echo "$base_sha")
    git diff --name-only "$base" "$head" > "$TMP/files-$n"
    included_numbers+=("$n")
    since=""
    if [[ "$(previous_sha "$n")" == "$head" ]]; then
      since=$(previous_since "$n")
    fi
    jq -c --arg sha "$head" --arg since "$since" --argjson stale "$stale" \
      --arg head_sha "${head_sha:-}" --arg head_state "$head_state" --argjson checks "$checks" \
      '{number, sha: $sha, title, url}
       + (if $since != "" then {since: $since} else {} end)
       + (if $stale then {stale: true, head: $head_sha, head_state: $head_state, checks: $checks} else {} end)' \
      <<< "$item" >> "$TMP/included.jsonl"
    log "#$n: merged ($(wc -l < "$TMP/files-$n" | tr -d ' ') files)"
  else
    conflicts=$(conflict_details)
    reset_tree
    jq -c --arg sha "$head" --argjson conflicts "$conflicts" \
      '{number, sha: $sha, title, url, conflicts: $conflicts}' <<< "$item" >> "$TMP/skipped.jsonl"
    log "#$n: does not merge cleanly ($(jq -r 'map(.path) | join(", ") | if . == "" then "no conflicting path reported" else . end' <<< "$conflicts")); skipping"
  fi
done 3< <(jq -c '.[]' <<< "$queue")

# The published tree carries base's workflows, whatever the PRs did to them.
git rm -rfq --ignore-unmatch -- .github/workflows
if git rev-parse -q --verify "$base_sha:.github/workflows" >/dev/null 2>&1; then
  git checkout -q "$base_sha" -- .github/workflows
fi
tree=$(git write-tree)

# ---------------------------------------------------------------------------
# Publish.
# ---------------------------------------------------------------------------
commit_message() {
  local headline="compose: $BASE@${base_sha:0:7}"
  if [[ -s "$TMP/included.jsonl" ]]; then
    echo "$headline + $(jq -r '"#\(.number)"' "$TMP/included.jsonl" | paste -sd+ - | sed 's/+/ + /g')"
  else
    echo "$headline (no pull requests labelled)"
  fi
  echo
  echo "base: $BASE@$base_sha"
  if jq -e 'select((.since // "") == "" and (.stale | not))' "$TMP/included.jsonl" >/dev/null 2>&1; then
    echo "included (new or updated):"
    jq -r 'select((.since // "") == "" and (.stale | not)) | "  - #\(.number) \(.title) (\(.sha[0:7]))"' "$TMP/included.jsonl"
  fi
  if jq -e 'select((.since // "") != "" and (.stale | not))' "$TMP/included.jsonl" >/dev/null 2>&1; then
    echo "included (unchanged):"
    jq -r 'select((.since // "") != "" and (.stale | not)) | "  - #\(.number) \(.title) (\(.sha[0:7])) — since \(.since[0:7])"' "$TMP/included.jsonl"
  fi
  if jq -e 'select(.stale)' "$TMP/included.jsonl" >/dev/null 2>&1; then
    echo "included (previously composed commit; newest not green yet):"
    jq -r 'select(.stale) | "  - #\(.number) \(.title) (\(.sha[0:7])) — newest \(.head[0:7]) has checks \(.head_state)" + (if (.checks | length) > 0 then ": " + (.checks | join(", ")) else "" end)' "$TMP/included.jsonl"
  fi
  if [[ -s "$TMP/skipped.jsonl" ]]; then
    echo "skipped (does not merge cleanly):"
    jq -r '"  - #\(.number) \(.title) (\(.sha[0:7])) — " + (if (.conflicts | length) == 0 then "does not merge cleanly" else "conflicts on " + (.conflicts | map("\(.path) (with \(.with | join(", ")))") | join(", ")) end)' "$TMP/skipped.jsonl"
  fi
  if [[ -s "$TMP/held.jsonl" ]]; then
    echo "held back (checks not passed):"
    jq -r '"  - #\(.number) \(.title) (\(.sha[0:7])) — checks \(.state)" + (if (.checks | length) > 0 then ": " + (.checks | join(", ")) else "" end)' "$TMP/held.jsonl"
  fi
  if [[ -n ${GITHUB_RUN_ID:-} ]]; then
    echo
    echo "recomputed by run ${GITHUB_RUN_ID} (${GITHUB_EVENT_NAME:-unknown event})"
  fi
  # Machine-readable trailers: what the next run reads back as "previous".
  if [[ -s "$TMP/included.jsonl" ]]; then
    echo
    jq -r '"Composed: #\(.number) \(.sha)" + (if (.since // "") != "" then " since \(.since)" else "" end)' "$TMP/included.jsonl"
  fi
}

# write_result <changed> <pushed> <deleted> <commit>
write_result() {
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
    if ! retry 3 git push -q origin --delete "$BRANCH"; then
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
if [[ -n $tip && "$parent" != "$tip" ]]; then
  log "$BASE's workflows changed since the last composition; re-rooting $BRANCH on $BASE"
fi
commit=$(git commit-tree "$tree" -p "$parent" -m "$(commit_message)")

if [[ $COMPOSE_DRY_RUN == "true" ]]; then
  log "composed tree ${tree:0:7} differs from $BRANCH — not pushing (dry run)"
  write_result true false false "$commit"
  exit 0
fi

# The one genuinely fatal step: without this push, $BRANCH still points at an
# earlier composition and everything downstream would build and deploy that.
if ! push_branch "$BRANCH" "$commit" "$tip"; then
  err "could not push the composed $BRANCH branch"
  exit 1
fi
log "pushed ${commit:0:7} to $BRANCH"
write_result true true false "$commit"
