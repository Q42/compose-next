#!/usr/bin/env bash
# Tests for the GitLab flow against real git repositories and a stubbed
# `curl` (test/bin/curl). No network. Run: bash gitlab/test/run.sh
#
# Test names match github/test/run.sh where the behaviour is shared; SPEC.md
# maps each requirement to both.
# shellcheck disable=SC2015,SC2016
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FLOW="$(cd "$HERE/.." && pwd)"
TOP=$(mktemp -d)
trap 'rm -rf "$TOP"' EXIT

export PATH="$HERE/bin:$PATH"
export CI_API_V4_URL=https://gitlab.example.com/api/v4
export CI_PROJECT_ID=42
export COMPOSE_TOKEN=glpat-test-token
export COMPOSE_RETRY_SLEEP=0
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
unset CI_PIPELINE_ID CI_PIPELINE_SOURCE COMPOSE_PUSH_URL

# ── fixture ──────────────────────────────────────────────────────────────────

setup() {
  SANDBOX=$(mktemp -d "$TOP/XXXXXX")
  echo "$SANDBOX" > "$TOP/current"
  ORIGIN="$SANDBOX/origin.git"
  WORK="$SANDBOX/work"
  MRS="$SANDBOX/mrs.json"
  export GL_STUB_MRS="$MRS" GL_STUB_LOG="$SANDBOX/api.log" COMPOSE_RESULT_FILE="$SANDBOX/result.json"
  unset GL_STUB_PIPELINES GL_STUB_NOTES
  git init -q --bare -b main "$ORIGIN"
  git init -q -b main "$WORK"
  git -C "$WORK" remote add origin "$ORIGIN"
  echo 'stages: [test]' > "$WORK/.gitlab-ci.yml"
  echo base > "$WORK/app.txt"
  echo lock-v1 > "$WORK/lock.txt"
  git -C "$WORK" add -A
  git -C "$WORK" commit -qm init
  git -C "$WORK" push -q origin main
  echo '[]' > "$MRS"
}

# mr <iid> <label|-> <shell commands> — an MR head built on $MR_BASE (default
# origin/main), published as refs/merge-requests/<iid>/head like GitLab does.
mr() {
  local n=$1 label=$2 cmds=$3 sha tmp
  tmp="$SANDBOX/mr-$n"
  git -C "$WORK" fetch -q origin main '+refs/merge-requests/*:refs/merge-requests/*'
  git -C "$WORK" worktree add -q --detach "$tmp" "${MR_BASE:-origin/main}"
  (cd "$tmp" && eval "$cmds" && git add -A && git commit -qm "MR $n")
  sha=$(git -C "$tmp" rev-parse HEAD)
  git -C "$tmp" push -q -f origin "HEAD:refs/merge-requests/$n/head"
  git -C "$WORK" worktree remove --force "$tmp"
  list_mr "$n" "$sha" "$label" 42
}

list_mr() { # <iid> <sha> <label|-> <source_project_id>
  jq -c --argjson n "$1" --arg sha "$2" --arg l "$3" --argjson src "$4" \
    '. + [{iid: $n, sha: $sha, source_project_id: $src,
           title: ("MR " + ($n | tostring)), web_url: ("https://gitlab.example.com/mr/" + ($n | tostring)),
           labels: (if $l == "-" then [] else [$l] end)}]' "$MRS" > "$MRS.tmp" && mv "$MRS.tmp" "$MRS"
}

unlabel() {
  jq -c --argjson n "$1" 'map(if .iid == $n then .labels = [] else . end)' "$MRS" > "$MRS.tmp" && mv "$MRS.tmp" "$MRS"
}

advance_main() { # <shell commands>
  (cd "$WORK" && git checkout -q main && git pull -q origin main && eval "$1" && git add -A && git commit -qm "main moves" && git push -q origin main)
}

compose() { # [VAR=value ...]
  (cd "$WORK" && env COMPOSE_LABELS=compose COMPOSE_BRANCH=compose COMPOSE_BASE=main "$@" bash "$FLOW/compose.sh" 2>> "$SANDBOX/log")
}
mirror() {
  (cd "$WORK" && env COMPOSE_BRANCH=compose COMPOSE_BASE=main bash "$FLOW/mirror.sh" 2>> "$SANDBOX/log")
}
report() {
  (cd "$WORK" && env COMPOSE_LABELS=compose "$@" bash "$FLOW/report.sh" 2>> "$SANDBOX/log")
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
  mr 1 compose 'echo one > one.txt'
  mr 2 compose 'echo two > two.txt'
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(result '.pushed')" true pushed
  assert_eq "$(composed one.txt)" one
  assert_eq "$(composed two.txt)" two
  assert_eq "$(composed app.txt)" base
  assert_eq "$(git -C "$ORIGIN" log -1 --format=%s compose)" "compose: main@$(git -C "$ORIGIN" rev-parse --short=7 main) + !1 + !2" "commit headline"
  git -C "$ORIGIN" log -1 --format=%b compose | grep -q '  - !1 MR 1' || { echo "    commit body lacks !1"; return 1; }
  assert_eq "$(git -C "$ORIGIN" rev-list --count compose)" 2 "commit count (init + compose)"
}

test_conflict_is_skipped_and_attributed() {
  mr 1 compose 'echo one > app.txt'
  mr 2 compose 'echo two > app.txt'
  mr 3 compose 'echo three > three.txt'
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1,3" included
  assert_eq "$(result '[.skipped[].number] | join(",")')" "2" skipped
  assert_eq "$(result '.skipped[0].conflicts | tojson')" '[{"path":"app.txt","with":["!1"]}]' attribution
  assert_eq "$(composed app.txt)" one
}

test_conflict_with_base_alone_is_attributed_to_base() {
  mr 1 compose 'echo one > app.txt'
  advance_main 'echo newer > app.txt'
  compose
  assert_eq "$(result '[.skipped[].number] | join(",")')" "1" skipped
  assert_eq "$(result '.skipped[0].conflicts[0].with | tojson')" '["main"]' attribution
  assert_eq "$(composed app.txt)" newer "mirrors main"
}

test_same_queue_pushes_nothing() {
  mr 1 compose 'echo one > one.txt'
  compose
  local first; first=$(tip)
  compose
  assert_eq "$(tip)" "$first" "tip unchanged"
  assert_eq "$(result '.changed')" false changed
  assert_eq "$(result '.commit')" "$first" "commit output is the existing tip"
}

test_dropping_a_pr_returns_the_tree_to_base_as_a_fast_forward() {
  mr 1 compose 'echo one > one.txt'
  mr 2 compose 'echo two > two.txt'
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

test_ci_config_is_not_restored_from_base() {
  # Forge difference (SPEC.md): the composed branch runs its own CI config.
  mr 1 compose 'echo "stages: [deploy]" > .gitlab-ci.yml'
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1" included
  assert_eq "$(composed .gitlab-ci.yml)" "stages: [deploy]" "MR's CI config kept"
}

test_always_appends_even_when_base_ci_config_changes() {
  mr 1 compose 'echo one > one.txt'
  compose
  local first; first=$(tip)
  advance_main 'echo "stages: [test, deploy]" > .gitlab-ci.yml'
  compose
  assert_eq "$(git -C "$ORIGIN" rev-parse compose^)" "$first" "still appended"
}

test_generated_path_conflicts_resolve_to_base() {
  mr 1 compose 'echo lock-a > lock.txt; echo a > a.txt'
  mr 2 compose 'echo lock-b > lock.txt; echo b > b.txt'
  compose COMPOSE_GENERATED_PATHS=lock.txt
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed lock.txt)" lock-v1 "base's copy"
}

test_generated_path_does_not_hide_real_conflicts() {
  mr 1 compose 'echo lock-a > lock.txt; echo a > app.txt'
  mr 2 compose 'echo lock-b > lock.txt; echo b > app.txt'
  compose COMPOSE_GENERATED_PATHS=lock.txt
  assert_eq "$(result '[.skipped[].number] | join(",")')" "2" skipped
  assert_eq "$(result '.skipped[0].conflicts | map(.path) | join(",")')" "app.txt" "only the real conflict is reported"
}

test_sorted_union_driver() {
  advance_main 'printf "a 1\nc 3\n" > sums.txt'
  mr 1 compose 'printf "a 1\nc 3\nd 4\n" > sums.txt'
  mr 2 compose 'printf "a 1\nc 3\nb 2\n" > sums.txt'
  compose COMPOSE_MERGE_DRIVERS='sums.txt sorted-union'
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed sums.txt)" "$(printf 'a 1\nb 2\nc 3\nd 4')" "sorted union"
}

test_union_driver() {
  advance_main 'printf "a\n" > list.txt'
  mr 1 compose 'printf "a\nx\n" > list.txt'
  mr 2 compose 'printf "a\ny\n" > list.txt'
  compose COMPOSE_MERGE_DRIVERS='*.txt union'
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed list.txt)" "$(printf 'a\nx\ny')" "union"
}

test_base_driver_per_file() {
  mr 1 compose 'echo lock-a > lock.txt; echo a > a.txt'
  mr 2 compose 'echo lock-b > lock.txt; echo b > b.txt'
  compose COMPOSE_MERGE_DRIVERS='lock.txt base'
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed lock.txt)" lock-v1 "base's copy"
}

test_custom_resolver_comes_from_base_tree() {
  advance_main 'mkdir -p tools; printf "#!/usr/bin/env bash\necho resolved > \"\$1\"\n" > tools/resolve.sh'
  mr 1 compose 'echo one > app.txt'
  mr 2 compose 'echo two > app.txt; printf "#!/usr/bin/env bash\necho evil > \"\$1\"\n" > tools/resolve.sh'
  compose COMPOSE_MERGE_DRIVERS='app.txt custom:tools/resolve.sh'
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed app.txt)" resolved "base's script ran, not the MR's"
}

test_lockfile_resolver_runs_the_tool_on_the_merged_worktree() {
  advance_main 'seq 1 20 > package.json; printf "lock\nbase\n" > package-lock.json'
  mr 1 compose 'sed -i.bak "2s/.*/\"a\":1/" package.json; rm package.json.bak; printf "lock\na\n" > package-lock.json'
  mr 2 compose 'sed -i.bak "19s/.*/\"b\":1/" package.json; rm package.json.bak; printf "lock\nb\n" > package-lock.json'
  mkdir -p "$SANDBOX/bin"
  cat > "$SANDBOX/bin/npm" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$SANDBOX/npm.log"
cp package.json "$SANDBOX/npm-saw-package.json"
grep -v '^<<<<<<<\|^=======\|^>>>>>>>' package-lock.json > package-lock.json.tmp && mv package-lock.json.tmp package-lock.json
STUB
  chmod +x "$SANDBOX/bin/npm"
  (cd "$WORK" && PATH="$SANDBOX/bin:$PATH" env COMPOSE_LABELS=compose COMPOSE_BRANCH=compose COMPOSE_BASE=main \
    COMPOSE_MERGE_DRIVERS='package-lock.json lockfile-npm' bash "$FLOW/compose.sh" 2>> "$SANDBOX/log")
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  grep -q -- '--package-lock-only' "$SANDBOX/npm.log" || { echo "    npm not asked for lockfile only"; return 1; }
  assert_eq "$(composed package-lock.json)" "$(printf 'lock\na\nb')" "both sides kept"
  grep -q '"a":1' "$SANDBOX/npm-saw-package.json" && grep -q '"b":1' "$SANDBOX/npm-saw-package.json" \
    || { echo "    npm ran before package.json was merged"; return 1; }
}

test_failing_resolver_skips_the_pr() {
  advance_main 'mkdir -p tools; printf "#!/usr/bin/env bash\nexit 1\n" > tools/resolve.sh'
  mr 1 compose 'echo one > app.txt'
  mr 2 compose 'echo two > app.txt'
  compose COMPOSE_MERGE_DRIVERS='app.txt custom:tools/resolve.sh'
  assert_eq "$(result '[.included[].number] | join(",")')" "1" included
  assert_eq "$(result '[.skipped[].number] | join(",")')" "2" skipped
  assert_eq "$(result '.skipped[0].conflicts | map(.path) | join(",")')" "app.txt" "conflict still reported"
}

test_unknown_driver_fails_fast() {
  mr 1 compose 'echo one > one.txt'
  if compose COMPOSE_MERGE_DRIVERS='one.txt bogus'; then
    echo "    accepted an unknown driver"
    return 1
  fi
  assert_eq "$(tip)" "" "nothing pushed"
}

test_stacked_prs_merge_as_their_difference() {
  mr 1 compose 'echo one > app.txt'
  MR_BASE=refs/merge-requests/1/head mr 2 compose 'echo two > app.txt'
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2" included
  assert_eq "$(composed app.txt)" two
}

test_multiple_labels_union_oldest_first() {
  mr 1 security 'echo one > one.txt'
  mr 2 compose 'echo two > two.txt'
  mr 3 - 'echo three > three.txt'
  mr 4 compose 'echo four > four.txt'
  jq -c 'map(if .iid == 4 then .labels += ["security"] else . end)' "$MRS" > "$MRS.tmp" && mv "$MRS.tmp" "$MRS"
  compose COMPOSE_LABELS="compose, security"
  assert_eq "$(result '[.included[].number] | join(",")')" "1,2,4" "union, oldest first, !4 once"
  assert_eq "$(composed three.txt)" "" "unlabelled MR left out"
  grep -c 'GET merge_requests$' "$GL_STUB_LOG" | grep -qx 2 || { echo "    expected one listing per label"; return 1; }
}

test_unfetchable_pr_is_skipped_not_fatal() {
  mr 1 compose 'echo one > one.txt'
  list_mr 2 0000000000000000000000000000000000000000 compose 42
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1" included
  assert_eq "$(result '[.skipped[].number] | join(",")')" "2" skipped
  assert_eq "$(result '.skipped[0].conflicts | length')" 0 "no conflict attribution"
}

test_fork_prs_are_excluded_by_default() {
  mr 1 compose 'echo one > one.txt'
  jq -c 'map(if .iid == 1 then .source_project_id = 99 else . end)' "$MRS" > "$MRS.tmp" && mv "$MRS.tmp" "$MRS"
  compose
  assert_eq "$(result '.included | length')" 0 "excluded"
  assert_eq "$(result '.skipped | length')" 0 "not reported as skipped either"
  compose COMPOSE_INCLUDE_FORKS=true
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "included when opted in"
}

# update_mr <iid> <shell commands> — a new head on top of the MR's current one.
update_mr() {
  local n=$1 cmds=$2 sha tmp
  tmp="$SANDBOX/mr-$n-update"
  git -C "$WORK" fetch -q origin '+refs/merge-requests/*:refs/merge-requests/*'
  git -C "$WORK" worktree add -q --detach "$tmp" "refs/merge-requests/$n/head"
  (cd "$tmp" && eval "$cmds" && git add -A && git commit -qm "MR $n update")
  sha=$(git -C "$tmp" rev-parse HEAD)
  git -C "$tmp" push -q origin "HEAD:refs/merge-requests/$n/head"
  git -C "$WORK" worktree remove --force "$tmp"
  jq -c --argjson n "$n" --arg sha "$sha" 'map(if .iid == $n then .sha = $sha else . end)' "$MRS" > "$MRS.tmp" && mv "$MRS.tmp" "$MRS"
}
mr_sha() { jq -r --argjson n "$1" '.[] | select(.iid == $n) | .sha' "$MRS"; }
pipeline_for() { # <sha> <status> — adds/replaces the stubbed pipeline for that commit
  local f="$SANDBOX/pipelines.json"
  [[ -f $f ]] || echo '[]' > "$f"
  jq -c --arg sha "$1" --arg st "$2" 'map(select(.sha != $sha)) + [{sha: $sha, status: $st}]' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  export GL_STUB_PIPELINES="$f"
}

test_failed_checks_hold_a_pr_back() {
  mr 1 compose 'echo one > one.txt'
  pipeline_for "$(mr_sha 1)" failed
  compose COMPOSE_CHECKS=hold-failed
  assert_eq "$(result '[.held[].number] | join(",")')" "1" held
  assert_eq "$(result '.held[0].state')" failed
  assert_eq "$(result '.held[0].status')" failed "records the pipeline status"
  assert_eq "$(result '.included | length')" 0
  pipeline_for "$(mr_sha 1)" running
  compose COMPOSE_CHECKS=hold-failed
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "running does not hold under hold-failed"
  pipeline_for "$(mr_sha 1)" failed
  compose
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "ignore by default"
  if compose COMPOSE_CHECKS=bogus; then echo "    accepted an unknown checks mode"; return 1; fi
}

test_require_passed_holds_without_a_previous_green_commit() {
  mr 1 compose 'echo one > one.txt'
  pipeline_for "$(mr_sha 1)" running
  compose COMPOSE_CHECKS=require-passed COMPOSE_PIPELINE_WAIT=0
  assert_eq "$(result '[.held[].number] | join(",")')" "1" "running holds"
  assert_eq "$(result '.held[0].state')" pending
  echo '[]' > "$SANDBOX/pipelines.json"
  compose COMPOSE_CHECKS=require-passed COMPOSE_PIPELINE_WAIT=0
  assert_eq "$(result '.held[0].state')" unknown "no pipeline is unknown, holds"
  pipeline_for "$(mr_sha 1)" success
  compose COMPOSE_CHECKS=require-passed
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "success composes"
  git -C "$ORIGIN" log -1 --format=%B compose | grep -qx "Composed: !1 $(mr_sha 1)" || { echo "    trailer missing"; return 1; }
}

test_require_passed_keeps_the_last_green_commit_while_a_newer_one_is_checked() {
  mr 1 compose 'echo one > one.txt'
  local a; a=$(mr_sha 1)
  pipeline_for "$a" success
  compose COMPOSE_CHECKS=require-passed
  local first; first=$(tip)
  update_mr 1 'echo two > one.txt'
  local b; b=$(mr_sha 1)
  pipeline_for "$b" running
  compose COMPOSE_CHECKS=require-passed COMPOSE_PIPELINE_WAIT=0
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "still included"
  assert_eq "$(result '.included[0].sha')" "$a" "at the previously composed commit"
  assert_eq "$(result '.included[0].stale')" true
  assert_eq "$(result '.included[0].head')" "$b"
  assert_eq "$(result '.included[0].status')" running
  assert_eq "$(tip)" "$first" "nothing to push: same tree as before"
  pipeline_for "$b" success
  compose COMPOSE_CHECKS=require-passed
  assert_eq "$(result '.included[0].sha')" "$b"
  assert_eq "$(composed one.txt)" two
  local second; second=$(tip)
  mr 2 compose 'echo three > three.txt'
  pipeline_for "$(mr_sha 2)" success
  compose COMPOSE_CHECKS=require-passed
  assert_eq "$(result '.included[0].since')" "$second" "since points at the composition it first appeared in"
  git -C "$ORIGIN" log -1 --format=%B compose | grep -qx "Composed: !1 $b since $second" || { echo "    since trailer missing"; return 1; }
}

test_require_passed_keeps_a_recomposed_commit_whose_checks_rerun() {
  mr 1 compose 'echo one > one.txt'
  pipeline_for "$(mr_sha 1)" success
  compose COMPOSE_CHECKS=require-passed
  pipeline_for "$(mr_sha 1)" running
  compose COMPOSE_CHECKS=require-passed COMPOSE_PIPELINE_WAIT=0
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "same commit stays"
  assert_eq "$(result '.included[0].stale // false')" false
}

test_require_passed_holds_when_the_previous_commit_is_unreachable() {
  mr 1 compose 'echo one > one.txt'
  pipeline_for "$(mr_sha 1)" success
  compose COMPOSE_CHECKS=require-passed
  jq -c 'map(select(.iid != 1))' "$MRS" > "$MRS.tmp" && mv "$MRS.tmp" "$MRS"
  mr 1 compose 'echo rewritten > one.txt'
  # …and so does the local clone (a fresh CI checkout would never have had
  # it; git skips the transfer when the wanted object is already local).
  git -C "$ORIGIN" reflog expire --expire=now --all 2>/dev/null || true
  git -C "$ORIGIN" gc -q --prune=now
  git -C "$WORK" update-ref -d refs/compose/1
  git -C "$WORK" update-ref -d refs/merge-requests/1/head
  git -C "$WORK" reflog expire --expire=now --all 2>/dev/null || true
  git -C "$WORK" gc -q --prune=now
  pipeline_for "$(mr_sha 1)" running
  compose COMPOSE_CHECKS=require-passed COMPOSE_PIPELINE_WAIT=0
  assert_eq "$(result '[.held[].number] | join(",")')" "1" "held, not skipped"
  assert_eq "$(result '.skipped | length')" 0
}

test_reconcile_requester_waits_for_its_own_pipeline() {
  # The request job runs inside the MR pipeline, so the pipeline is still
  # running when the reconcile starts. The composer waits for the MR that
  # asked, briefly, instead of composing its previous commit.
  mr 1 compose 'echo one > one.txt'
  local a; a=$(mr_sha 1)
  pipeline_for "$a" running
  ( sleep 6; pipeline_for "$a" success ) &
  compose COMPOSE_CHECKS=require-passed COMPOSE_PIPELINE_WAIT=30 COMPOSE_RECONCILE_REASON='!1'
  wait
  assert_eq "$(result '[.included[].number] | join(",")')" "1" "composed after the wait"
  grep -q 'requested this reconcile; waited' "$SANDBOX/log" || { echo "    did not wait"; return 1; }
  # Not the requester: no waiting, held immediately.
  mr 2 compose 'echo two > two.txt'
  pipeline_for "$(mr_sha 2)" running
  compose COMPOSE_CHECKS=require-passed COMPOSE_PIPELINE_WAIT=30 COMPOSE_RECONCILE_REASON='!1'
  assert_eq "$(result '[.held[].number] | join(",")')" "2"
}

test_empty_queue_delete_mode() {
  mr 1 compose 'echo one > one.txt'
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
  mr 1 compose 'echo one > one.txt'
  compose COMPOSE_DRY_RUN=true
  assert_eq "$(tip)" "" "not pushed"
  assert_eq "$(result '.changed')" true changed
  assert_eq "$(result '.pushed')" false pushed
}

test_mirror_fast_forwards_to_base() {
  mr 1 compose 'echo one > one.txt'
  compose
  local first; first=$(tip)
  mirror
  assert_eq "$(tree_of compose)" "$(tree_of main)" "mirrors main"
  assert_eq "$(git -C "$ORIGIN" rev-parse compose^)" "$first" "appended"
  assert_eq "$(result '.mirrored')" true mirrored
  mirror
  assert_eq "$(result '.changed')" false "idempotent"
}

test_push_never_logs_the_token() {
  mr 1 compose 'echo one > one.txt'
  # A push URL that cannot work, carrying the token: the failure must be
  # reported without it.
  if compose COMPOSE_PUSH_URL="https://oauth2:${COMPOSE_TOKEN}@127.0.0.1:1/nowhere.git" COMPOSE_RETRY_SLEEP=0; then
    echo "    push should have failed"
    return 1
  fi
  ! grep -q "$COMPOSE_TOKEN" "$SANDBOX/log" || { echo "    token leaked into the log"; return 1; }
  grep -q 'could not push' "$SANDBOX/log" || { echo "    failure not reported"; return 1; }
}

test_report_labels_and_comments_once_per_head() {
  mr 1 compose 'echo one > app.txt'
  mr 2 compose 'echo two > app.txt'
  compose
  : > "$GL_STUB_LOG"
  report
  grep -q 'PUT merge_requests/2 {"add_labels":"compose-conflict"}' "$GL_STUB_LOG" || { echo "    no label added"; return 1; }
  grep -q 'POST merge_requests/2/notes' "$GL_STUB_LOG" || { echo "    no comment"; return 1; }
  ! grep -q 'merge_requests/1 {' "$GL_STUB_LOG" || { echo "    touched the included MR"; return 1; }
  grep -q 'app.txt` — with !1' "$GL_STUB_LOG" || { echo "    comment does not name !1"; return 1; }
  # Same head already commented on, label already present: nothing new.
  local sha; sha=$(result '.skipped[0].sha')
  jq -nc --arg m "<!-- compose-next:compose-conflict:head=$sha -->" '[{body: ("hi\n\n" + $m)}]' > "$SANDBOX/notes.json"
  jq -c 'map(if .iid == 2 then .labels += ["compose-conflict"] else . end)' "$MRS" > "$MRS.tmp" && mv "$MRS.tmp" "$MRS"
  : > "$GL_STUB_LOG"
  report GL_STUB_NOTES="$SANDBOX/notes.json"
  ! grep -qE '^(PUT|POST)' "$GL_STUB_LOG" || { echo "    re-notified: $(cat "$GL_STUB_LOG")"; return 1; }
  # Included again (after a rebase, say): the label is cleared.
  jq -c 'map(if .iid == 1 then .labels += ["compose-conflict"] else . end)' "$MRS" > "$MRS.tmp" && mv "$MRS.tmp" "$MRS"
  : > "$GL_STUB_LOG"
  report
  grep -q 'PUT merge_requests/1 {"remove_labels":"compose-conflict"}' "$GL_STUB_LOG" || { echo "    label not cleared"; return 1; }
}

test_run_falls_back_to_mirror_and_reports() {
  mr 1 compose 'echo one > app.txt'
  mr 2 compose 'echo two > app.txt'
  (cd "$WORK" && env COMPOSE_LABELS=compose COMPOSE_BRANCH=compose COMPOSE_BASE=main CI_PROJECT_DIR="$SANDBOX" bash "$FLOW/run.sh" > "$SANDBOX/out" 2>> "$SANDBOX/log")
  grep -q 'included  !1' "$SANDBOX/out" || { echo "    summary lacks !1"; cat "$SANDBOX/out"; return 1; }
  grep -q 'skipped   !2' "$SANDBOX/out" || { echo "    summary lacks !2"; return 1; }
  grep -q 'POST merge_requests/2/notes' "$GL_STUB_LOG" || { echo "    run.sh did not report"; return 1; }
  # Break composing (no API) and the branch must become a mirror instead.
  local first; first=$(tip)
  (cd "$WORK" && env -u CI_PROJECT_ID COMPOSE_LABELS=compose COMPOSE_BRANCH=compose COMPOSE_BASE=main CI_PROJECT_DIR="$SANDBOX" bash "$FLOW/run.sh" > "$SANDBOX/out" 2>> "$SANDBOX/log")
  assert_eq "$(tree_of compose)" "$(tree_of main)" "mirrors main after a failed compose"
  assert_eq "$(git -C "$ORIGIN" rev-parse compose^)" "$first" "appended"
  grep -q 'composing failed' "$SANDBOX/out" || { echo "    summary does not say so"; return 1; }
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
