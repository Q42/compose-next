# Specification

The contract both flows implement. The merge loop, drivers, trailers and
reporting mechanics live in `src/core`; `src/github` and `src/gitlab` each
answer the forge questions (listing, head ref, check state, labels,
comments) and carry their own policy (what is restored from base, when to
re-root). Each rule names the test that pins it in `test/`.

"PR" below means pull request or merge request.

## Composition

| # | Rule | Test |
| - | ---- | ---- |
| C1 | The branch is base plus every open PR carrying any configured label, merged in ascending number. | `independent prs all merge`, `multiple labels union` |
| C2 | Labels are OR'd. One listing per label; a PR with several labels is composed once. | `multiple labels union` |
| C3 | Merges are real `--no-ff` merges in a scratch worktree. A PR stacked on an included PR merges as their difference. | `stacked prs merge as their difference` |
| C4 | Only the resulting tree is published: one commit, no PR commit becomes an ancestor. | `independent prs all merge` (commit count) |
| C5 | The commit's parent is the previous tip. Every push is a fast-forward; a PR leaving the queue shows in the branch's diff as a change back to base. | `dropping a pr returns the tree to base` |
| C6 | Push only when the tree changed. Same queue, same base, no push. | `same queue pushes nothing` |
| C7 | An empty queue composes to base's tree (`empty-queue: mirror`) or deletes the branch (`delete`). | `dropping a pr returns the tree to base`, `empty queue delete mode` |
| C8 | Fork PRs are excluded unless `include-forks`. Excluded is neither included nor skipped. | `fork prs are excluded by default` |
| C9 | The push leases on the tip the run read. | `a failed push is fatal and never logs the token`; lease in `pushBranch` |
| C10 | `dry-run` pushes, labels and comments on nothing and still reports the queue. | `dry run pushes nothing` |
| C11 | The commit message records base, every included PR, every skipped PR with its conflicts, every held PR, and the run. | `independent prs all merge` |

## Conflicts

| # | Rule | Test |
| - | ---- | ---- |
| K1 | A PR that does not merge is skipped; the queue continues. | `a conflicting pr is skipped and attributed` |
| K2 | Each conflicting path is attributed to the included PRs that changed it, or to base when none did. | `a conflicting pr is skipped and attributed`, `a conflict with base alone` |
| K3 | A head that cannot be fetched is skipped with no conflict attribution, not fatal. | `an unfetchable pr is skipped` |
| K4 | `generated-paths`: a conflict confined to declared paths resolves each declared path, whole, to base's copy. Any other conflicting path still skips the PR. | `generated path conflicts resolve to base, but never hide real ones` |
| K5 | `merge-drivers` rules (`<pattern> <driver>`, gitattributes syntax) live in `info/attributes`, never the tree. | `a custom resolver comes from base` |
| K6 | `union`, `sorted-union` run as git merge drivers during the merge. | `sorted-union and union drivers` |
| K7 | `base`, `lockfile-npm`, `lockfile-pnpm`, `lockfile-yarn`, `custom:<path>` run after the merge stopped, on the worktree, where other paths are already merged. | `base driver per file`, `a lockfile resolver runs the tool on the merged worktree` |
| K8 | A custom resolver is read from base's tree before any PR is merged. | `a custom resolver comes from base` |
| K9 | A failing resolver skips the PR; the conflict is reported as usual. | `a failing resolver skips the pr` |
| K10 | An unknown driver name fails the run before anything is pushed. | `an unknown driver fails before anything is pushed` |

## Checks

| # | Rule | Test |
| - | ---- | ---- |
| H1 | `checks` is `ignore` (default), `hold-failed` or `require-passed`; anything else fails before anything is read. The state of a head is `passed`, `failed`, `pending` or `unknown` (GitHub: check runs + commit statuses; GitLab: head pipeline, matched on SHA). | `hold-failed holds only failed`; `check state` (GitHub), `pipeline state` (GitLab) |
| H2 | `hold-failed` holds only `failed`. Pending and unknown compose. | `hold-failed holds only failed`; `check state` (GitHub), `pipeline state` (GitLab) |
| H3 | `require-passed` composes only `passed`. A not-passed head whose PR was composed last time is composed at that previous commit instead (`stale: true`, `head`, `head_state`), so a push never undeploys a PR. With no previous commit it is held. | `require-passed holds without a previous green commit`, `require-passed keeps the last green commit` |
| H4 | A head that was itself composed last time stays composed whatever its checks say now. | `require-passed keeps a recomposed commit` |
| H5 | A previous commit that can no longer be fetched holds the PR; it is not reported as a conflict. | `require-passed holds when the previous commit is no longer reachable` |
| H6 | Held is recorded separately from skipped and gets no label and no comment. | `report` only touches included and skipped |
| H7 | Memory lives in the composed commit's message, as `Composed: #<n> <sha>[ since <commit>]` trailers (`!<n>` on GitLab). Nothing is added to the tree. `since` is the composition a commit first appeared in. | `require-passed keeps the last green commit` |
| H8 | GitHub only: `ignored-checks` names checks that never count (for the inclusion check itself). | `hold-failed holds only failed`; `check state` (GitHub), `pipeline state` (GitLab) |
| H9 | GitLab only: the MR named in `COMPOSE_RECONCILE_REASON` is waited for, up to `pipeline-wait` seconds, while pending. Its pipeline is still running when it requests a reconcile, because the request job is part of it. | `waits for the mr that requested the reconcile` |

## Reporting

| # | Rule | Test |
| - | ---- | ---- |
| R1 | Reporting runs after the push. A reporting failure never fails the run; the next run retries. | entrypoints: report failures are warnings |
| R2 | Skipped PRs get the conflict label (`<first label>-conflict` unless set) and one comment per head SHA, with a marker keyed on that SHA. | `labels and comments once per head` |
| R3 | Label and comment are checked independently. | `labels and comments once per head` |
| R4 | The comment names each path and its culprit and gives advice that matches: rebase for base, resolve-or-wait for a queued PR. | `advice matches the cause` (GitHub), `labels and comments once per head` (GitLab) |
| R5 | An included PR carrying the conflict label loses it. | `labels and comments once per head` |
| R6 | The run prints one line per PR and the outcome (pushed, unchanged, mirrored, deleted). | `summaryLines`, both entrypoints |

## Failure

| # | Rule | Test |
| - | ---- | ---- |
| F1 | A failed listing composes without that label's PRs and warns. | `a failed listing composes without that label and warns` |
| F2 | If composing crashes, the branch is set to base's tree, appended on the current tip, `mirrored: true`, and reporting is skipped. | `mirror fast-forwards to base`; fallback in both entrypoints |
| F3 | Being unable to push is fatal. | `a failed push is fatal and never logs the token` |
| F4 | Network calls retry. | `retry` in `src/core/git.ts` |
| F5 | The token never appears in output. | `a failed push is fatal and never logs the token`; GitHub pushes with checkout's credential helper |

## Landing

| # | Rule | Test |
| - | ---- | ---- |
| L1 | Landing composes fresh from base (dry, nothing pushed, nothing restored from base) and pushes one commit onto base with parents `base tip + every included head` and the composed tree. | `lands one commit with base and every pr head as parents`, `lands pr workflow changes` |
| L2 | `require-proven` (default): the composed branch tip's `base:` line and `Composed:` trailers must match the fresh composition exactly (base SHA, PR set, PR SHAs); a missing branch refuses. | `refuses when base moved…`, `refuses when a pr head differs…`, `refuses when a labelled pr would land…`, `refuses when the composed branch does not exist` |
| L3 | `require-approved`: every included PR approved; the refusal names the unapproved ones. | `require-approved refuses unapproved prs and names them` |
| L4 | `checks` applies as for composing but a not-green head excludes the PR; nothing stale is landed. | `a not-green head excludes its pr rather than landing an older commit` |
| L5 | `dry-run` builds the commit and pushes nothing. An empty composition is "nothing to land", not a failure. | `dry run builds the commit but pushes nothing`, `nothing to land is not a failure` |
| L6 | The push leases on the base tip the composition used. | `pushBranch` lease |

## Result

Both flows write the same JSON (`compose-result.json`):

```
branch, base, base_sha, tree, commit, changed, pushed, deleted, mirrored,
included[]: {number, sha, title, url}
skipped[]:  {number, sha, title, url, conflicts[]: {path, with[]}}
held[]:     {number, sha, title, url, state, checks[]}   (GitHub)
            {number, sha, title, url, state, status}     (GitLab)
```

An included entry carries `since` when the same commit was composed before,
and `stale: true, head, head_state` (plus `checks` / `status`) when it is a
previously composed commit standing in for a newer, not-yet-green head.

`with` holds `"#12"` / `"!12"` or the base branch name.

## Forge differences

| Topic | GitHub | GitLab |
| ----- | ------ | ------ |
| Head ref | `refs/pull/<n>/head` | `refs/merge-requests/<iid>/head` |
| CI config in the composed tree | `.github/workflows` always replaced with base's. `GITHUB_TOKEN` cannot push workflow changes, and the composed branch's workflows must not come from a PR. When base's workflows changed since the last composition the commit is re-rooted on base (`re-roots on base when base workflows changed`); conflicts there never skip a PR (`always come from base`). | Not restored (`ci config is not restored from base`). `.gitlab-ci.yml` can include files from anywhere, and an MR pipeline already runs the MR's own config. Always appends (`always appends`). |
| Triggers | `pull_request_target` label/sync/close events, push to base, schedule, dispatch. Label changes by `GITHUB_TOKEN` start no workflow. | No label events. Push to base, a trigger job from MR pipelines, and a schedule (required). |
| Write token | `GITHUB_TOKEN` in a `pull_request_target` job; the workflow file comes from base. | A protected project access token, so it is absent from MR pipelines, which run the MR's own config. The request job carries only a trigger token. |
| Per-PR status | `this-pr-status` output and an inclusion check job on the PR. | None; the label and comment are the signal. |
| Check signal | check runs + commit statuses for the head SHA; `ignored-checks` | head pipeline status for the head SHA; waits for the reconcile requester |
| Fork detection | `isCrossRepository` | `source_project_id != CI_PROJECT_ID` |
| Push auth | checkout's credential helper | `COMPOSE_PUSH_URL` with the token; output scrubbed |

## Design rules

Distilled from three in-house implementations (bash on GitHub Actions for a
Kubernetes staging cluster, a smaller one for a preview environment, Go on
GitLab for a monorepo). Each learned something the others had not.

**Derived and disposable.** Every run rebuilds the branch from base. There is
no unlabel, close or merge handling: the listing just stops returning the PR.
Never push to the branch by hand.

**Composing never blocks deploying.** A PR that does not merge is a normal
outcome. An empty queue is a mirror of base, which deploys fine. A failed
listing composes as a mirror; the next run retries. Reporting runs after the
push and is best-effort. The only fatal outcome is being unable to push: a
stale branch would silently deploy content nobody asked for. If composing
itself crashes, the action pushes a mirror of base (`mirrored: true`). An
environment tracking base is wrong; one stuck on an old composition is worse,
because nothing looks broken.

**Push on tree change, not queue change.** Same labels, same base, same
tree, no push. This makes it cheap to run on every event plus a daily
backstop.

**Append, don't rewrite.** Each run adds one commit on the previous tip, so
every push is a fast-forward. `git log <branch>` is the audit trail of what
was deployed when. GitHub's `paths:` filters on the branch see the exact
delta between compositions, including a PR dropping out, which appears as a
change back to base so its services redeploy. `--force-with-lease` on the
tip the run read makes a concurrent run fail loudly instead of discarding
the other's result.

**…except when `GITHUB_TOKEN` would refuse.** It cannot push a commit that
changes `.github/workflows` relative to its parent. The composed tree always
carries base's workflows, so that diff is non-empty only when base's
workflows changed since the last composition. The action detects this and
re-roots on base for that run. A PAT or App token with `workflows`
permission never re-roots.

**Real merges, one parentless commit.** `--no-ff` merges in the worktree
mean a PR stacked on another queued PR merges as just the difference between
them. (The squash-based implementation hit this first: a squash records no
parent, so a stacked PR re-applied its parent's changes and conflicted with
itself. It fixed that with `git merge-recursive` and explicit bases. Real
merges need no special case.) Only the tree is published; PR commits never
become ancestors of anything.

**Workflows come from base.** A labelled PR changes what the composed branch
builds, never what the workflows building it do. Conflicts in workflow files
never skip a PR; base's copy wins regardless.

**Conflicts are attributed.** The comment names each conflicting path and
whether it clashes with base or a specific queued PR. The advice differs:
rebase clears a conflict with base; a conflict with #12 needs #12 resolved
or landed first.

**Notify once per head SHA.** The comment carries a marker with the PR's head
SHA. Same conflict on the same commit: silence. New commit, still
conflicting: new comment. The marker excludes base's SHA on purpose, or every
push to base would re-notify. Label and comment are checked and retried
independently; an earlier version commented after labelling, and a failed
comment then looked "already notified" forever.

**Only green, with memory.** `checks: require-passed` composes a PR only
when its head's checks passed. On its own that rule would undeploy a PR on
every push and redeploy it minutes later, which is why the first
implementations only held `failed`. The fix is memory: the composed commit's
message records which commit each PR was composed at (`Composed: #12 <sha>`
trailers), and a PR whose newest commit is not green yet stays at that
commit. In the message, not the tree, so an empty queue is still
byte-identical to base and nothing extra ever lands anywhere. Held PRs get no
label and no comment: the check is already on the PR. Two individually green
PRs that break each other are a semantic conflict this cannot catch; the
composed build fails and `git log` names the suspects. On GitLab the composer
also waits briefly for the MR that requested the reconcile, whose pipeline is
necessarily still running when the request arrives.

**Generated files are not conflicts.** A checked-in generated file is a
function of every merged PR's sources; a merge can only pick one side, so
there is nothing for a human to decide. `generated-paths` resolves such
conflicts to base's copy. The constraint: whatever builds the composed
branch must regenerate those files, or the branch serves base's copy while
claiming the PR is included. Lockfiles usually do not qualify. Better still,
stop committing the file.

**Merge drivers are pluggable.** `merge-drivers` maps gitattributes patterns
to drivers:

```yaml
merge-drivers: |
  go.sum            sorted-union
  pnpm-lock.yaml    lockfile-pnpm
  CHANGELOG.md      custom:scripts/merge-changelog.sh
```

`union` and `sorted-union` are real git merge drivers. `base`,
`lockfile-npm`, `lockfile-pnpm`, `lockfile-yarn` and `custom:<path>` are
resolvers that run after the merge stopped with conflicts, on the worktree,
where everything else is already merged. That distinction matters: git
invokes merge drivers on temp files before updating the worktree, so a
lockfile tool run as a driver would regenerate against the old
`package.json`. The lockfile resolvers use the package manager's own
conflict resolution (`npm install --package-lock-only`, `pnpm install
--lockfile-only`, `yarn install`) and need the tool and registry access in
the compose job. A custom resolver gets the conflicted path as its argument
and must leave it resolved; it is read from base's tree before any PR
merges. Rules go into `info/attributes`, not the tree, so a PR cannot add
one. A failing resolver skips the PR like any other conflict.

**Forks are out by default.** Whatever deploys the branch runs that code
with your credentials. `include-forks: true` opts in.

**Network calls retry.** A blip on fetch, list or push used to fail the whole
compose and, through `needs:`, the deploy.
