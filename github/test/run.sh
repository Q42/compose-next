#!/usr/bin/env bash
# Tests for compose.sh, mirror.sh and report.sh against real git repositories
# and a stubbed `gh` (test/bin/gh). No network. Run: bash test/run.sh
# shellcheck disable=SC2015,SC2016
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACTION="$(cd "$HERE/.." && pwd)"
TOP=$(mktemp -d)
trap 'rm -rf "$TOP"' EXIT

export PATH="$HERE/bin:$PATH"
export GITHUB_REPOSITORY=acme/widgets
export COMPOSE_RETRY_SLEEP=0
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
unset GITHUB_RUN_ID GITHUB_EVENT_NAME

# ── fixture ──────────────────────────────────────────────────────────────────

setup() {
  SANDBOX=$(mktemp -d "$TOP/XXXXXX")
  echo "$SANDBOX" > "$TOP/current"
  ORIGIN="$SANDBOX/origin.git"
  WORK="$SANDBOX/work"
  PRS="$SANDBOX/prs.json"
  export GH_STUB_PRS="$PRS" GH_STUB_LOG="$SANDBOX/gh.log" COMPOSE_RESULT_FILE="$SANDBOX/result.json"
  unset GH_STUB_CHECKS GH_STUB_COMMENTS
  git init -q --bare -b main "$ORIGIN"
  git init -q -b main "$WORK"
  git -C "$WORK" remote add origin "$ORIGIN"
  mkdir -p "$WORK/.github/workflows"
  echo 'name: ci' > "$WORK/.github/workflows/ci.yml"
  echo base > "$WORK/app.txt"
  echo lock-v1 > "$WORK/lock.txt"
  git -C "$WORK" add -A
  git -C "$WORK" commit -qm init
  git -C "$WORK" push -q origin main
  echo '[]' > "$PRS"
}

# pr <number> <label|-> <shell commands> — a PR head built on $PR_BASE
# (default origin/main), published as refs/pull/<n>/head like GitHub does.
pr() {
  local n=$1 label=$2 cmds=$3 sha tmp
  tmp="$SANDBOX/pr-$n"
  git -C "$WORK" fetch -q origin main '+refs/pull/*:refs/pull/*'
  git -C "$WORK" worktree add -q --detach "$tmp" "${PR_BASE:-origin/main}"
  (cd "$tmp" && eval "$cmds" && git add -A && git commit -qm "PR $n")
  sha=$(git -C "$tmp" rev-parse HEAD)
  git -C "$tmp" push -q -f origin "HEAD:refs/pull/$n/head"
  git -C "$WORK" worktree remove --force "$tmp"
  list_pr "$n" "$sha" "$label" false
}

list_pr() { # <number> <sha> <label|-> <isCrossRepository>
  jq -c --argjson n "$1" --arg sha "$2" --arg l "$3" --argjson fork "$4" \
    '. + [{number: $n, headRefOid: $sha, isCrossRepository: $fork,
           title: ("PR " + ($n | tostring)), url: ("https://example.com/pr/" + ($n | tostring)),
           labels: (if $l == "-" then [] else [$l] end)}]' "$PRS" > "$PRS.tmp" && mv "$PRS.tmp" "$PRS"
}

unlabel() {
  jq -c --argjson n "$1" 'map(if .number == $n then .labels = [] else . end)' "$PRS" > "$PRS.tmp" && mv "$PRS.tmp" "$PRS"
}

advance_main() { # <shell commands>
  (cd "$WORK" && git checkout -q main && git pull -q origin main && eval "$1" && git add -A && git commit -qm "main moves" && git push -q origin main)
}

compose() { # [VAR=value ...]
  (cd "$WORK" && env COMPOSE_LABELS=compose COMPOSE_BRANCH=compose COMPOSE_BASE=main "$@" bash "$ACTION/compose.sh" 2>> "$SANDBOX/log")
}
mirror() {
  (cd "$WORK" && env COMPOSE_BRANCH=compose COMPOSE_BASE=main bash "$ACTION/mirror.sh" 2>> "$SANDBOX/log")
}
report() {
  (cd "$WORK" && env COMPOSE_LABELS=compose "$@" bash "$ACTION/report.sh" 2>> "$SANDBOX/log")
}

tip() { git -C "$ORIGIN" rev-parse -q --verify refs/heads/compose 2>/dev/null || true; }
tree_of() { git -C "$ORIGIN" rev-parse "$1^{tree}"; }
composed() { git -C "$ORIGIN" show "compose:$1" 2>/dev/null; }
result() { jq -r "$1" "$COMPOSE_RESULT_FILE"; }

assert_eq() { # <actual> <expected> [what]
  if [[ "$1" != "$2" ]]; then
    echo "    ${3:-assertion} failed"
    echo "      expected: $2"
    echo "      actual:   $1"
    return 1
  fi
}

# ── tests ────────────────────────────────────────────────────────────────────

test_independent_prs_all_merge() {
  pr 1 compose 'echo one > one.txt'
  pr 2 compose 'echo two > two.txt'
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(result '.pushed')" true pushed
  assert_eq "$(composed one.txt)" one
  assert_eq "$(composed two.txt)" two
  assert_eq "$(composed app.txt)" base
  assert_eq "$(git -C "$ORIGIN" log -1 --format=%s compose)" "compose: main@$(git -C "$ORIGIN" rev-parse --short=7 main) + #1 + #2" "commit headline"
  git -C "$ORIGIN" log -1 --format=%b compose | grep -q '  - #1 PR 1' || { echo "    commit body lacks #1"; return 1; }
  # One commit, no PR ancestry.
  assert_eq "$(git -C "$ORIGIN" rev-list --count compose)" 2 "commit count (init + compose)"
}

test_conflict_is_skipped_and_attributed() {
  pr 1 compose 'echo one > app.txt'
  pr 2 compose 'echo two > app.txt'
  pr 3 compose 'echo three > three.txt'
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1,3" included
  assert_eq "$(result '[.skipped[].number] | join(",")')" "2" skipped
  assert_eq "$(result '.skipped[0].conflicts | tojson')" '[{"path":"app.txt","with":["#1"]}]' attribution
  assert_eq "$(composed app.txt)" one
  assert_eq "$(composed three.txt)" three
}

test_conflict_with_base_alone_is_attributed_to_base() {
  pr 1 compose 'echo one > app.txt'
  advance_main 'echo newer > app.txt'
  compose
  assert_eq "$(result '[.skipped[].number] | join(",")')" "1" skipped
  assert_eq "$(result '.skipped[0].conflicts[0].with | tojson')" '["main"]' attribution
  assert_eq "$(composed app.txt)" newer "mirrors main"
}

test_same_queue_pushes_nothing() {
  pr 1 compose 'echo one > one.txt'
  compose
  local first; first=$(tip)
  compose
  assert_eq "$(tip)" "$first" "tip unchanged"
  assert_eq "$(result '.changed')" false changed
  assert_eq "$(result '.commit')" "$first" "commit output is the existing tip"
}

test_dropping_a_pr_returns_the_tree_to_base_as_a_fast_forward() {
  pr 1 compose 'echo one > one.txt'
  pr 2 compose 'echo two > two.txt'
  compose
  local first; first=$(tip)
  unlabel 2
  compose
  assert_eq "$(composed one.txt)" one
  assert_eq "$(composed two.txt)" "" "two.txt gone"
  assert_eq "$(git -C "$ORIGIN" rev-parse compose^)" "$first" "appended onto previous tip"
  unlabel 1
  compose
  assert_eq "$(tree_of compose)" "$(tree_of main)" "empty queue mirrors main's tree"
}

test_workflows_always_come_from_base() {
  pr 1 compose 'echo "name: evil" > .github/workflows/ci.yml; echo "name: new" > .github/workflows/new.yml; echo one > one.txt'
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1" included
  assert_eq "$(composed .github/workflows/ci.yml)" "name: ci" "workflow restored"
  assert_eq "$(composed .github/workflows/new.yml)" "" "added workflow dropped"
  assert_eq "$(composed one.txt)" one
}

test_workflow_conflicts_never_skip_a_pr() {
  pr 1 compose 'echo "name: a" > .github/workflows/ci.yml; echo one > one.txt'
  pr 2 compose 'echo "name: b" > .github/workflows/ci.yml; echo two > two.txt'
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed .github/workflows/ci.yml)" "name: ci"
}

test_reroots_when_base_workflows_change() {
  pr 1 compose 'echo one > one.txt'
  compose
  local first; first=$(tip)
  advance_main 'echo "name: ci2" > .github/workflows/ci.yml'
  compose
  assert_eq "$(git -C "$ORIGIN" rev-parse compose^)" "$(git -C "$ORIGIN" rev-parse main)" "parent is main, not $first"
  assert_eq "$(composed .github/workflows/ci.yml)" "name: ci2"
  assert_eq "$(composed one.txt)" one
  # And appends again afterwards.
  local second; second=$(tip)
  pr 2 compose 'echo two > two.txt'
  compose
  assert_eq "$(git -C "$ORIGIN" rev-parse compose^)" "$second" "appended again"
}

test_generated_path_conflicts_resolve_to_base() {
  pr 1 compose 'echo lock-a > lock.txt; echo a > a.txt'
  pr 2 compose 'echo lock-b > lock.txt; echo b > b.txt'
  compose COMPOSE_GENERATED_PATHS=lock.txt
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed lock.txt)" lock-v1 "base's copy"
  assert_eq "$(composed a.txt)" a
  assert_eq "$(composed b.txt)" b
}

test_generated_path_does_not_hide_real_conflicts() {
  pr 1 compose 'echo lock-a > lock.txt; echo a > app.txt'
  pr 2 compose 'echo lock-b > lock.txt; echo b > app.txt'
  compose COMPOSE_GENERATED_PATHS=lock.txt
  assert_eq "$(result '[.skipped[].number] | join(",")')" "2" skipped
  assert_eq "$(result '.skipped[0].conflicts | map(.path) | join(",")')" "app.txt" "only the real conflict is reported"
}

test_stacked_prs_merge_as_their_difference() {
  pr 1 compose 'echo one > app.txt'
  PR_BASE=refs/pull/1/head pr 2 compose 'echo two > app.txt'
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed app.txt)" two
}

test_multiple_labels_union_oldest_first() {
  pr 1 security 'echo one > one.txt'
  pr 2 compose 'echo two > two.txt'
  pr 3 - 'echo three > three.txt'
  pr 4 compose 'echo four > four.txt'
  jq -c 'map(if .number == 4 then .labels += ["security"] else . end)' "$PRS" > "$PRS.tmp" && mv "$PRS.tmp" "$PRS"
  compose COMPOSE_LABELS="compose, security"
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2,4" "union, oldest first, #4 once"
  assert_eq "$(composed three.txt)" "" "unlabelled PR left out"
  compose COMPOSE_LABELS=security
  assert_eq "$(result '[.included[].number] | join(",")')" "1,4" "single label"
}

test_sorted_union_driver() {
  advance_main 'printf "a 1\nc 3\n" > sums.txt'
  pr 1 compose 'printf "a 1\nc 3\nd 4\n" > sums.txt'
  pr 2 compose 'printf "a 1\nc 3\nb 2\n" > sums.txt'
  compose COMPOSE_MERGE_DRIVERS='sums.txt sorted-union'
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed sums.txt)" "$(printf 'a 1\nb 2\nc 3\nd 4')" "sorted union"
}

test_union_driver() {
  advance_main 'printf "a\n" > list.txt'
  pr 1 compose 'printf "a\nx\n" > list.txt'
  pr 2 compose 'printf "a\ny\n" > list.txt'
  compose COMPOSE_MERGE_DRIVERS='*.txt union'
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed list.txt)" "$(printf 'a\nx\ny')" "union"
}

test_base_driver_per_file() {
  pr 1 compose 'echo lock-a > lock.txt; echo a > a.txt'
  pr 2 compose 'echo lock-b > lock.txt; echo b > b.txt'
  compose COMPOSE_MERGE_DRIVERS='lock.txt base'
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed lock.txt)" lock-v1 "base's copy"
}

test_custom_resolver_comes_from_base_tree() {
  advance_main 'mkdir -p tools; printf "#!/usr/bin/env bash\necho resolved > \"\$1\"\n" > tools/resolve.sh'
  pr 1 compose 'echo one > app.txt'
  pr 2 compose 'echo two > app.txt; printf "#!/usr/bin/env bash\necho evil > \"\$1\"\n" > tools/resolve.sh'
  compose COMPOSE_MERGE_DRIVERS='app.txt custom:tools/resolve.sh'
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed app.txt)" resolved "base's script ran, not the PR's"
}

test_lockfile_resolver_runs_the_tool_on_the_merged_worktree() {
  advance_main 'seq 1 20 > package.json; printf "lock\nbase\n" > package-lock.json'
  pr 1 compose 'sed -i.bak "2s/.*/\"a\":1/" package.json; rm package.json.bak; printf "lock\na\n" > package-lock.json'
  pr 2 compose 'sed -i.bak "19s/.*/\"b\":1/" package.json; rm package.json.bak; printf "lock\nb\n" > package-lock.json'
  # A stand-in npm: records how it was called and what package.json it saw,
  # then "resolves" by dropping the markers and keeping both sides.
  mkdir -p "$SANDBOX/bin"
  cat > "$SANDBOX/bin/npm" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$SANDBOX/npm.log"
cp package.json "$SANDBOX/npm-saw-package.json"
grep -v '^<<<<<<<\|^=======\|^>>>>>>>' package-lock.json > package-lock.json.tmp && mv package-lock.json.tmp package-lock.json
STUB
  chmod +x "$SANDBOX/bin/npm"
  (cd "$WORK" && PATH="$SANDBOX/bin:$PATH" env COMPOSE_LABELS=compose COMPOSE_BRANCH=compose COMPOSE_BASE=main \
    COMPOSE_MERGE_DRIVERS='package-lock.json lockfile-npm' bash "$ACTION/compose.sh" 2>> "$SANDBOX/log")
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  grep -q -- '--package-lock-only' "$SANDBOX/npm.log" || { echo "    npm not asked for lockfile only"; return 1; }
  assert_eq "$(composed package-lock.json)" "$(printf 'lock\na\nb')" "both sides kept"
  grep -q '"a":1' "$SANDBOX/npm-saw-package.json" && grep -q '"b":1' "$SANDBOX/npm-saw-package.json" \
    || { echo "    npm ran before package.json was merged: $(cat "$SANDBOX/npm-saw-package.json")"; return 1; }
}

test_failing_resolver_skips_the_pr() {
  advance_main 'mkdir -p tools; printf "#!/usr/bin/env bash\nexit 1\n" > tools/resolve.sh'
  pr 1 compose 'echo one > app.txt'
  pr 2 compose 'echo two > app.txt'
  compose COMPOSE_MERGE_DRIVERS='app.txt custom:tools/resolve.sh'
  assert_eq "$(result '[.included[].number] | join(",")')" "1" included
  assert_eq "$(result '[.skipped[].number] | join(",")')" "2" skipped
  assert_eq "$(result '.skipped[0].conflicts | map(.path) | join(",")')" "app.txt" "conflict still reported"
}

test_unknown_driver_fails_fast() {
  pr 1 compose 'echo one > one.txt'
  if compose COMPOSE_MERGE_DRIVERS='one.txt bogus'; then
    echo "    accepted an unknown driver"
    return 1
  fi
  assert_eq "$(tip)" "" "nothing pushed"
}

test_unfetchable_pr_is_skipped_not_fatal() {
  pr 1 compose 'echo one > one.txt'
  list_pr 2 0000000000000000000000000000000000000000 compose false
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1" included
  assert_eq "$(result '[.skipped[].number] | join(",")')" "2" skipped
  assert_eq "$(result '.skipped[0].conflicts | length')" 0 "no conflict attribution"
}

test_fork_prs_are_excluded_by_default() {
  pr 1 compose 'echo one > one.txt'
  jq -c 'map(if .number == 1 then .isCrossRepository = true else . end)' "$PRS" > "$PRS.tmp" && mv "$PRS.tmp" "$PRS"
  compose
  assert_eq "$(result '.included | length')" 0 "excluded"
  assert_eq "$(result '.skipped | length')" 0 "not reported as skipped either"
  compose COMPOSE_INCLUDE_FORKS=true
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "included when opted in"
}

# update_pr <number> <shell commands> — a new head on top of the PR's current one.
update_pr() {
  local n=$1 cmds=$2 sha tmp
  tmp="$SANDBOX/pr-$n-update"
  git -C "$WORK" fetch -q origin '+refs/pull/*:refs/pull/*'
  git -C "$WORK" worktree add -q --detach "$tmp" "refs/pull/$n/head"
  (cd "$tmp" && eval "$cmds" && git add -A && git commit -qm "PR $n update")
  sha=$(git -C "$tmp" rev-parse HEAD)
  git -C "$tmp" push -q origin "HEAD:refs/pull/$n/head"
  git -C "$WORK" worktree remove --force "$tmp"
  jq -c --argjson n "$n" --arg sha "$sha" 'map(if .number == $n then .headRefOid = $sha else . end)' "$PRS" > "$PRS.tmp" && mv "$PRS.tmp" "$PRS"
}
pr_sha() { jq -r --argjson n "$1" '.[] | select(.number == $n) | .headRefOid' "$PRS"; }
checks_for() { # <sha> <json> — what the stub answers for that commit's check runs
  mkdir -p "$SANDBOX/checks"
  echo "$2" > "$SANDBOX/checks/$1.json"
}
PASSED='{"check_runs":[{"name":"ci","status":"completed","conclusion":"success"}]}'
FAILED='{"check_runs":[{"name":"lint","status":"completed","conclusion":"failure"},{"name":"build","status":"completed","conclusion":"success"}]}'
PENDING='{"check_runs":[{"name":"ci","status":"in_progress","conclusion":null}]}'

test_failed_checks_hold_a_pr_back() {
  pr 1 compose 'echo one > one.txt'
  checks_for "$(pr_sha 1)" "$FAILED"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=hold-failed
  assert_eq "$(result '[.held[].number] | join(",")')" "1" held
  assert_eq "$(result '.held[0].state')" failed "records the state"
  assert_eq "$(result '.held[0].checks | tojson')" '["lint"]' "names the check"
  assert_eq "$(result '.included | length')" 0
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=hold-failed COMPOSE_IGNORED_CHECKS=lint
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "ignored check does not hold"
  checks_for "$(pr_sha 1)" "$PENDING"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=hold-failed
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "pending does not hold under hold-failed"
  checks_for "$(pr_sha 1)" "$FAILED"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks"
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "ignore by default"
  if compose COMPOSE_CHECKS=bogus; then echo "    accepted an unknown checks mode"; return 1; fi
}

test_require_passed_holds_without_a_previous_green_commit() {
  pr 1 compose 'echo one > one.txt'
  checks_for "$(pr_sha 1)" "$PENDING"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  assert_eq "$(result '[.held[].number] | join(",")')" "1" "pending holds"
  assert_eq "$(result '.held[0].state')" pending
  checks_for "$(pr_sha 1)" '{"check_runs":[]}'
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  assert_eq "$(result '.held[0].state')" unknown "no checks at all is unknown, holds"
  checks_for "$(pr_sha 1)" "$PASSED"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "passed composes"
  git -C "$ORIGIN" log -1 --format=%B compose | grep -qx "Composed: #1 $(pr_sha 1)" || { echo "    trailer missing"; return 1; }
}

test_require_passed_keeps_the_last_green_commit_while_a_newer_one_is_checked() {
  pr 1 compose 'echo one > one.txt'
  local a; a=$(pr_sha 1)
  checks_for "$a" "$PASSED"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  local first; first=$(tip)
  update_pr 1 'echo two > one.txt'
  local b; b=$(pr_sha 1)
  checks_for "$b" "$PENDING"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "still included"
  assert_eq "$(result '.included[0].sha')" "$a" "at the previously composed commit"
  assert_eq "$(result '.included[0].stale')" true
  assert_eq "$(result '.included[0].head')" "$b" "names the newest commit"
  assert_eq "$(result '.included[0].head_state')" pending
  assert_eq "$(tip)" "$first" "nothing to push: same tree as before"
  # The newer commit goes green: composed, and the trailer moves with it.
  checks_for "$b" "$PASSED"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  assert_eq "$(result '.included[0].sha')" "$b"
  assert_eq "$(composed one.txt)" two
  git -C "$ORIGIN" log -1 --format=%B compose | grep -qx "Composed: #1 $b" || { echo "    trailer not updated"; return 1; }
  # Composed again unchanged: recorded as such, back to the commit it first appeared in.
  local second; second=$(tip)
  pr 2 compose 'echo three > three.txt'
  checks_for "$(pr_sha 2)" "$PASSED"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  assert_eq "$(result '.included[0].since')" "$second" "since points at the composition it first appeared in"
  git -C "$ORIGIN" log -1 --format=%B compose | grep -qx "Composed: #1 $b since $second" || { echo "    since trailer missing"; return 1; }
  git -C "$ORIGIN" log -1 --format=%B compose | grep -q 'included (unchanged):' || { echo "    message section missing"; return 1; }
}

test_require_passed_keeps_a_recomposed_commit_whose_checks_rerun() {
  pr 1 compose 'echo one > one.txt'
  checks_for "$(pr_sha 1)" "$PASSED"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  checks_for "$(pr_sha 1)" "$PENDING"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "same commit stays"
  assert_eq "$(result '.included[0].stale // false')" false "not stale: it is the newest commit"
}

test_require_passed_holds_when_the_previous_commit_is_unreachable() {
  pr 1 compose 'echo one > one.txt'
  local a; a=$(pr_sha 1)
  checks_for "$a" "$PASSED"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  # Force-push: the new head does not descend from the composed commit, and
  # origin forgets the old one.
  jq -c 'map(select(.number != 1))' "$PRS" > "$PRS.tmp" && mv "$PRS.tmp" "$PRS"
  pr 1 compose 'echo rewritten > one.txt'
  # …and so does the local clone (a fresh CI checkout would never have had
  # it; git skips the transfer when the wanted object is already local).
  git -C "$ORIGIN" reflog expire --expire=now --all 2>/dev/null || true
  git -C "$ORIGIN" gc -q --prune=now
  git -C "$WORK" update-ref -d refs/compose/1
  git -C "$WORK" update-ref -d refs/pull/1/head
  git -C "$WORK" reflog expire --expire=now --all 2>/dev/null || true
  git -C "$WORK" gc -q --prune=now
  checks_for "$(pr_sha 1)" "$PENDING"
  compose GH_STUB_CHECKS_DIR="$SANDBOX/checks" COMPOSE_CHECKS=require-passed
  assert_eq "$(result '[.held[].number] | join(",")')" "1" "held, not skipped"
  assert_eq "$(result '.skipped | length')" 0
}

test_empty_queue_delete_mode() {
  pr 1 compose 'echo one > one.txt'
  compose
  [[ -n "$(tip)" ]] || { echo "    branch should exist"; return 1; }
  unlabel 1
  compose COMPOSE_EMPTY_QUEUE=delete
  assert_eq "$(tip)" "" "branch deleted"
  assert_eq "$(result '.deleted')" true deleted
  compose COMPOSE_EMPTY_QUEUE=delete
  assert_eq "$(result '.changed')" false "nothing to do when already gone"
}

test_dry_run_pushes_nothing() {
  pr 1 compose 'echo one > one.txt'
  compose COMPOSE_DRY_RUN=true
  assert_eq "$(tip)" "" "not pushed"
  assert_eq "$(result '.changed')" true changed
  assert_eq "$(result '.pushed')" false pushed
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "still reports the queue"
}

test_mirror_fast_forwards_to_base() {
  pr 1 compose 'echo one > one.txt'
  compose
  local first; first=$(tip)
  mirror
  assert_eq "$(tree_of compose)" "$(tree_of main)" "mirrors main"
  assert_eq "$(git -C "$ORIGIN" rev-parse compose^)" "$first" "appended"
  assert_eq "$(result '.mirrored')" true mirrored
  mirror
  assert_eq "$(result '.changed')" false "idempotent"
}

test_report_labels_and_comments_once_per_head() {
  pr 1 compose 'echo one > app.txt'
  pr 2 compose 'echo two > app.txt'
  compose
  report
  grep -q "POST repos/acme/widgets/issues/2/labels" "$GH_STUB_LOG" || { echo "    no label added"; return 1; }
  grep -q "POST repos/acme/widgets/issues/2/comments" "$GH_STUB_LOG" || { echo "    no comment"; return 1; }
  ! grep -q "issues/1/" "$GH_STUB_LOG" || { echo "    touched the included PR"; return 1; }
  # Same head already commented on, label already present: nothing new.
  local sha; sha=$(result '.skipped[0].sha')
  jq -c --arg m "<!-- compose-next:compose-conflict:head=$sha -->" '[{body: ("hi\n\n" + $m)}]' <<< '[]' > "$SANDBOX/comments.json"
  jq -c 'map(if .number == 2 then .labels += ["compose-conflict"] else . end)' "$PRS" > "$PRS.tmp" && mv "$PRS.tmp" "$PRS"
  : > "$GH_STUB_LOG"
  report GH_STUB_COMMENTS="$SANDBOX/comments.json"
  ! grep -q "POST" "$GH_STUB_LOG" || { echo "    re-notified: $(cat "$GH_STUB_LOG")"; return 1; }
  # Included again (say, after a rebase): the label is cleared.
  jq -c 'map(if .number == 1 then .labels += ["compose-conflict"] else . end)' "$PRS" > "$PRS.tmp" && mv "$PRS.tmp" "$PRS"
  : > "$GH_STUB_LOG"
  report
  grep -q "DELETE repos/acme/widgets/issues/1/labels/compose-conflict" "$GH_STUB_LOG" || { echo "    label not cleared"; return 1; }
}

test_report_names_the_queue_pr_in_the_comment() {
  pr 1 compose 'echo one > app.txt'
  pr 2 compose 'echo two > app.txt'
  compose
  # Capture the comment body through a wrapper stub that records -f arguments.
  mkdir -p "$SANDBOX/bin"
  cat > "$SANDBOX/bin/gh" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" >> "$SANDBOX/args.log"
exec "$HERE/bin/gh" "\$@"
EOF
  chmod +x "$SANDBOX/bin/gh"
  (cd "$WORK" && PATH="$SANDBOX/bin:$PATH" env COMPOSE_LABELS=compose bash "$ACTION/report.sh" 2>> "$SANDBOX/log")
  grep -q 'app.txt` — with #1' "$SANDBOX/args.log" || { echo "    comment does not name #1"; cat "$SANDBOX/args.log"; return 1; }
  # shellcheck disable=SC2016
  grep -q 'rebasing onto `main` alone will not clear' "$SANDBOX/args.log" || { echo "    advice does not match cause"; return 1; }
}

# ── runner ───────────────────────────────────────────────────────────────────

pass=0
fail=0
for t in $(declare -F | awk '{print $3}' | grep '^test_'); do
  (
    set -e
    setup
    "$t"
  )
  rc=$?
  if (( rc == 0 )); then
    echo "ok   $t"
    pass=$((pass + 1))
  else
    echo "FAIL $t"
    if [[ -f "$(cat "$TOP/current")/log" ]]; then
      sed 's/^/      | /' "$(cat "$TOP/current")/log" | tail -n 20
    fi
    fail=$((fail + 1))
  fi
done
echo
echo "$pass passed, $fail failed"
(( fail == 0 ))
