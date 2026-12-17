#!/usr/bin/env bash
# lib.sh — shared by compose.sh, mirror.sh and report.sh. Sourced, never run.

log()  { echo "compose: $*" >&2; }
warn() { echo "::warning::$*" >&2; }
err()  { echo "::error::$*" >&2; }

# retry <attempts> <command...> — for everything that talks to the network.
# A transient blip on a fetch, listing or push used to fail an entire compose,
# and through `needs:` the deploy behind it.
retry() {
  local attempts=$1 n=1
  shift
  until "$@"; do
    if (( n >= attempts )); then
      return 1
    fi
    sleep $(( n * ${COMPOSE_RETRY_SLEEP:-5} ))
    n=$(( n + 1 ))
  done
}

# rev <ref> — the SHA a ref resolves to, or "" when it does not exist.
rev() { git rev-parse -q --verify "$1^{}" 2>/dev/null || true; }

abspath() {
  case "$1" in
    /*) echo "$1" ;;
    *) echo "$PWD/$1" ;;
  esac
}

# fetch_refs <base> <branch> — explicit refspecs, because a CI clone is not
# always configured with +refs/heads/*:refs/remotes/origin/* and a bare branch
# name would then only update FETCH_HEAD. The composed branch may not exist
# yet (first run), and a refspec naming a missing branch fails the whole
# fetch, so check first and drop any stale local copy of it.
fetch_refs() {
  local base=$1 branch=$2 heads
  local -a specs=("+refs/heads/$base:refs/remotes/origin/$base")
  heads=$(retry 3 git ls-remote --heads origin "$branch") || {
    err "cannot reach origin"
    return 1
  }
  if [[ -n $heads ]]; then
    specs+=("+refs/heads/$branch:refs/remotes/origin/$branch")
  else
    git update-ref -d "refs/remotes/origin/$branch" 2>/dev/null || true
  fi
  retry 3 git fetch -q origin "${specs[@]}"
  # Merges need merge bases; a shallow checkout has none.
  if [[ "$(git rev-parse --is-shallow-repository)" == "true" ]]; then
    retry 3 git fetch -q --unshallow origin
  fi
}

# choose_parent <base_sha> <tip> — the parent of the next composed commit.
#
# Appending onto the previous tip is preferred: every push is then a
# fast-forward, `git log <branch>` is the audit trail, and GitHub's `paths:`
# filters on the branch's push event see exactly what changed between two
# compositions (a PR that left the queue shows up as a change back to base).
#
# The exception is forced by GITHUB_TOKEN, which may not push a commit that
# changes anything under .github/workflows relative to its parent. The
# composed tree always carries the base branch's workflows, so the one moment
# that diff is non-empty is when base's workflows changed since the previous
# composition. Re-root on base then; the diff against that parent is clean.
choose_parent() {
  local base=$1 tip=$2
  if [[ -z $tip ]]; then
    echo "$base"
    return
  fi
  local tip_wf base_wf
  tip_wf=$(git rev-parse -q --verify "$tip:.github/workflows" 2>/dev/null || echo none)
  base_wf=$(git rev-parse -q --verify "$base:.github/workflows" 2>/dev/null || echo none)
  if [[ "$tip_wf" == "$base_wf" ]]; then
    echo "$tip"
  else
    echo "$base"
  fi
}

# push_branch <branch> <commit> <expected_tip> — lease on the tip this run
# read (empty: the branch must not exist yet), so a concurrent run fails
# loudly instead of one silently discarding the other's composition.
push_branch() {
  local branch=$1 commit=$2 tip=$3
  retry 3 git push -q --force-with-lease="refs/heads/$branch:$tip" origin "$commit:refs/heads/$branch"
}
