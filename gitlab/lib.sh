#!/usr/bin/env bash
# lib.sh — shared by compose.sh, mirror.sh and report.sh (GitLab flow).
# Sourced, never run. Parallel to github/lib.sh; SPEC.md is the contract.

log()  { echo "compose: $*" >&2; }
warn() { echo "compose: warning: $*" >&2; }
err()  { echo "compose: error: $*" >&2; }

# retry <attempts> <command...> — for everything that talks to the network.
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

rev() { git rev-parse -q --verify "$1^{}" 2>/dev/null || true; }

abspath() {
  case "$1" in
    /*) echo "$1" ;;
    *) echo "$PWD/$1" ;;
  esac
}

# ── GitLab API ───────────────────────────────────────────────────────────────
# Needs CI_API_V4_URL, CI_PROJECT_ID and COMPOSE_TOKEN. The token goes in a
# header, never in a URL: curl echoes URLs in errors.

# api <method> <path-under-project> [curl args…] — prints the body; fails on
# transport errors and on HTTP >= 300.
api() {
  local method=$1 path=$2 out code
  shift 2
  out=$(mktemp)
  if ! code=$(curl -sS -o "$out" -w '%{http_code}' -X "$method" \
      -H "PRIVATE-TOKEN: ${COMPOSE_TOKEN:?COMPOSE_TOKEN must be set}" "$@" \
      "${CI_API_V4_URL:?CI_API_V4_URL must be set}/projects/${CI_PROJECT_ID:?CI_PROJECT_ID must be set}/${path}"); then
    rm -f "$out"
    return 1
  fi
  if (( code >= 300 )); then
    log "$method $path → HTTP $code"
    rm -f "$out"
    return 1
  fi
  cat "$out"
  rm -f "$out"
}

api_json() { # <method> <path> <json body>
  api "$1" "$2" -H 'Content-Type: application/json' --data "$3"
}

# api_all <path> [query] — every page of a collection as one JSON array,
# following X-Next-Page (empty on the last page).
api_all() {
  local path=$1 query=${2:-} page=1 dir hdr next sep
  local -a pages=()
  dir=$(mktemp -d)
  while [[ -n $page ]]; do
    hdr="$dir/h$page"
    sep='?'
    if [[ -n $query ]]; then
      sep="?$query&"
    fi
    if ! api GET "${path}${sep}per_page=100&page=${page}" -D "$hdr" > "$dir/p$page"; then
      rm -rf "$dir"
      return 1
    fi
    pages+=("$dir/p$page")
    next=$(grep -i '^x-next-page:' "$hdr" 2>/dev/null | tr -d '\r' | awk '{print $2}' || true)
    page=$next
  done
  jq -s 'add // []' "${pages[@]}"
  rm -rf "$dir"
}

# ── git ──────────────────────────────────────────────────────────────────────

# fetch_refs <base> <branch> — explicit refspecs: a CI clone is not configured
# with +refs/heads/*:refs/remotes/origin/*. The composed branch may not exist
# yet, and a refspec naming a missing branch fails the whole fetch.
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
  if [[ "$(git rev-parse --is-shallow-repository)" == "true" ]]; then
    retry 3 git fetch -q --unshallow origin
  fi
}

# choose_parent <base_sha> <tip> — always the previous tip. GitLab places no
# restriction on what a token may push, so the branch is purely append-only.
choose_parent() {
  local base=$1 tip=$2
  if [[ -z $tip ]]; then
    echo "$base"
  else
    echo "$tip"
  fi
}

# scrub <text> — the push remote carries the token and git echoes remotes on
# failure.
scrub() {
  local text=$1
  if [[ -n ${COMPOSE_TOKEN:-} ]]; then
    text=${text//"$COMPOSE_TOKEN"/***}
  fi
  printf '%s' "$text"
}

# push_branch <branch> <commit> <expected_tip> — to $COMPOSE_PUSH_URL (a URL
# carrying the token, or a remote name; default origin), leasing on the tip
# this run read so a concurrent run fails loudly.
push_branch() {
  local branch=$1 commit=$2 tip=$3 out rc=0
  out=$(retry 3 git push -q --force-with-lease="refs/heads/$branch:$tip" \
    "${COMPOSE_PUSH_URL:-origin}" "$commit:refs/heads/$branch" 2>&1) || rc=$?
  if [[ -n $out ]]; then
    scrub "$out" >&2
    echo >&2
  fi
  return $rc
}

delete_branch() {
  local branch=$1 out rc=0
  out=$(retry 3 git push -q "${COMPOSE_PUSH_URL:-origin}" --delete "$branch" 2>&1) || rc=$?
  if [[ -n $out ]]; then
    scrub "$out" >&2
    echo >&2
  fi
  return $rc
}
