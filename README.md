# compose-next

<p align="center"><img src="docs/compose.svg" alt="Open PRs labelled staging are composed onto main into one staging branch, which your deploy ships; an unlabelled PR is left out and a conflicting one gets the staging-conflict label" width="900"></p>

Recompute one branch as your base branch plus every open pull request with a
label. One shared environment (staging, dev, preview) runs several PRs at
once without them overwriting each other.

Label a PR: it is on the branch. Unlabel, close or merge it: it is gone.

A GitHub Action and a GitLab CI/CD component sharing one TypeScript core,
with [`SPEC.md`](SPEC.md) as the contract.

**GitHub**

```yaml
- uses: actions/checkout@v4
  with:
    ref: main
    fetch-depth: 0
- uses: Q42/compose-next@v1
  with:
    labels: staging
    branch: staging
```

The action composes and reports. Deploying is yours: a job that checks out
the composed commit, or a workflow on `push: branches: [staging]`.
[`examples/compose.yml`](examples/compose.yml) is a complete workflow with
the inclusion check and a deploy job.

**GitLab**

```yaml
include:
  - component: $CI_SERVER_FQDN/q42/compose-next/compose@1.0.0
    inputs:
      labels: compute-next,security
      branch: compute-next
      version: 1.0.0
```

Pushing the branch starts its pipeline; your deploy job runs there with
`rules: - if: $CI_COMMIT_BRANCH == "compute-next"`. See [GitLab](#gitlab)
for the one-time setup.

## Why

When every PR deploys itself to a shared environment, the last pipeline to
finish wins. Two people testing two features overwrite each other; a
dependency bump that touches a lockfile wipes everything. Composing removes
the race by removing the racers: one branch, one writer, one deploy. What is
on the environment is exactly the set of labels.

Like a merge train, except evaluation starts while review is still happening.

## How it works

1. List open PRs carrying any of `labels`, ascending PR number. Oldest first:
   stable, obvious, and a long-lived PR is not displaced by a newcomer.
2. In a scratch worktree at `origin/<base>`, `git merge --no-ff` each PR's
   `refs/pull/<n>/head`.
3. A PR that does not merge is skipped, with its conflicting paths and what
   each clashes with. The queue continues without it.
4. Replace `.github/workflows` with base's copy. Take the resulting tree.
5. Same tree as the branch already has: stop. No push, no deploy.
6. Otherwise write one commit with that tree on the previous tip and push
   with `--force-with-lease`.
7. Label and comment on skipped PRs. After the push, best-effort.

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

## Triggers

A label change made with `GITHUB_TOKEN` starts no workflow, so applying the
conflict label does not re-trigger the action.

| Event | Covers |
| ----- | ------ |
| `pull_request_target: labeled` / `unlabeled` | the label itself |
| `pull_request_target: synchronize` (labelled PRs) | a push to a queued PR |
| `pull_request_target: closed` (labelled PRs) | a queued PR closing or merging |
| `push: main` | the base moved |
| `schedule` | backstop for a missed webhook |
| `workflow_dispatch` | by hand |

Gate the job with `if:` on the label name so unrelated PR events show
Skipped rather than a misleading green. See the example.

## Security

Run the compose job on `pull_request_target`, not `pull_request`. The
workflow definition then comes from base whatever a PR branch contains, and
the job gets a write token. The action never checks out or executes PR code
in that job, only git merges and `gh` calls, and its scripts come from this
repository, not the composed tree. Together with base's workflows in the
composed tree, a labelled PR cannot change what runs with the write token.

The jobs that build and deploy the composed branch do run every labelled
PR's code. Give them a read-only token. If labelling alone is not enough of
a gate, put them behind a GitHub Environment with required reviewers.

## Inclusion check

`pull_request_target` attaches the workflow's jobs to the triggering PR, so a
green compose next to a quiet skip reads as "this PR is staged" when it is
not. `this-pr-status` drives a separate job that fails when a labelled PR
was left out: `included`, `skipped`, `held`, `missing` (the listing lagged
behind a fresh label; re-run) or `compose-failed`. With `checks`, list that
job's name in `ignored-checks`, or a PR once skipped stays held by its own
red check. With `require-passed`, add a `workflow_run` trigger for your CI
workflow so checks going green recomposes (see the example).

## Inputs

| Input | Default | |
| ----- | ------- | - |
| `labels` | `compose` | Comma-separated. Any match composes. |
| `branch` | `compose` | Branch to rewrite. |
| `base` | `main` | Branch to compose onto. |
| `token` | `github.token` | Lists, pushes, labels, comments. Pass the same one to `actions/checkout`. |
| `include-forks` | `false` | Compose fork PRs. |
| `generated-paths` | | Paths whose conflicts resolve to base's copy. See caveat above. |
| `merge-drivers` | | `<pattern> <driver>` per line. See merge drivers above. |
| `checks` | `ignore` | `hold-failed`: leave out failed heads. `require-passed`: compose only green heads, keep a not-yet-green PR at its last composed commit. |
| `ignored-checks` | | Check names `checks` ignores. |
| `empty-queue` | `mirror` | `mirror` keeps a copy of base; `delete` removes the branch. |
| `conflict-label` | `<first label>-conflict` | Applied to skipped PRs. Created on first use. |
| `report` | `true` | Label and comment. |
| `dry-run` | `false` | Push, label and comment on nothing. |
| `git-user-name` / `git-user-email` | github-actions[bot] | Committer. |

## Outputs

| Output | |
| ------ | - |
| `changed` | Tree differs from what the branch held. Gate the deploy on it. |
| `pushed` | Branch pushed this run. |
| `deleted` | Branch deleted (`empty-queue: delete`). |
| `mirrored` | Compose failed; branch is a mirror of base. |
| `sha` | Composed commit. Check it out to build. |
| `tree` | Composed tree SHA. |
| `included` / `skipped` / `held` | Comma-separated PR numbers. |
| `this-pr-status` | PR events only. See inclusion check. |
| `result` | Everything as one line of JSON: |

```json
{
  "branch": "staging", "base": "main", "base_sha": "…", "tree": "…", "commit": "…",
  "changed": true, "pushed": true, "deleted": false, "mirrored": false,
  "included": [{"number": 12, "sha": "…", "title": "…", "url": "…"}],
  "skipped":  [{"number": 13, "sha": "…", "title": "…", "url": "…",
                "conflicts": [{"path": "app.ts", "with": ["#12"]},
                              {"path": "go.mod", "with": ["main"]}]}],
  "held":     [{"number": 14, "sha": "…", "title": "…", "url": "…", "state": "failed", "checks": ["lint"]}]
}
```

An included PR standing in at a previously composed commit carries
`"stale": true, "head": "<newest sha>", "head_state": "pending"`.

The step summary lists the same, one line per PR. The commit message
records it permanently.

## Deploying

- Same workflow: a `deploy` job with `needs: compose`, `if:
  needs.compose.outputs.changed == 'true'`, checking out
  `needs.compose.outputs.sha`. The example does this.
- Separate workflow on `push: branches: [staging]`, when your deploy has
  path filters. Every push is a fast-forward, so `paths:` sees the delta
  between compositions.

This must be the only thing deploying to that environment. Content-addressed
image tags pair well: most of a composed tree is byte-identical to something
already built.

## GitLab

Two jobs come from the component. `compose <branch>` runs on the default
branch and does the work. `request compose <branch>` runs last in every MR
pipeline and POSTs to the trigger API, so a push to a labelled MR recomposes
without waiting for the schedule. The split is the point: the compose token
can push branches and write to every MR, and an MR pipeline runs the MR's
own CI config, so that token is a protected variable and never present in
an MR pipeline.

One-time setup:

1. Labels: the composing labels and `<first label>-conflict`.
2. `COMPOSE_TOKEN`: a project access token, role Maintainer, scopes `api`
   and `write_repository`. CI variable, **protected**, masked.
3. `COMPOSE_TRIGGER_TOKEN`: a pipeline trigger token. CI variable, masked,
   **not** protected. Optional; without it reconciles come only from the
   default branch and the schedule.
4. Protect the composed branch: push allowed for Maintainers (so the token
   can), merge nobody, allow force push (the lease push counts as one).
5. A pipeline schedule on the default branch, every 10 minutes. GitLab
   starts no pipeline for a label change or a closed MR; the schedule is the
   only thing that notices those. One job per tick when nothing changed.

Every default-branch rule in your own CI config must say
`$CI_PIPELINE_SOURCE == "push"`, or it runs on every reconcile request and
schedule tick too. "Run pipeline" still reaches them via a separate
`$CI_PIPELINE_SOURCE == "web"` rule.

Differences from the GitHub flow, all in `SPEC.md`: the composed branch runs
its own CI config (nothing is restored from base), there is no per-MR status
check, and `checks` reads the head pipeline's status.

## Locally

Needs node 24+, git, and a clone with `origin`. GitHub flow: run the action
with `act`, or call the core from a script. GitLab flow:

```bash
COMPOSE_TOKEN=… CI_API_V4_URL=https://gitlab.com/api/v4 CI_PROJECT_ID=… \
COMPOSE_LABELS=compute-next COMPOSE_BRANCH=compute-next COMPOSE_DRY_RUN=true \
node dist/gitlab/index.js
```

Development: `npm ci`, `npm test` (vitest, real git repositories, in-memory
forges, no network), `npm run build` to refresh `dist/` (committed; CI checks
it is current). `src/core` is the merge loop, drivers and trailers;
`src/github` and `src/gitlab` are each forge's listing, check state, labels,
comments and entrypoint.

## Landing

Once the composition has proven itself, land it: `Q42/compose-next/land@v1`
(GitHub) or the `land` component (GitLab) push one commit onto base whose
parents are base's tip and every included PR head, with the freshly composed
tree. Every PR head becomes an ancestor of base, so the forge closes the PRs
as merged. No squash, no rewritten history; `git log --first-parent main`
shows one commit per landing. Nothing is restored from base here: a landing
is a real merge, so a PR's workflow changes land with it (which means
`GITHUB_TOKEN` cannot push it; use a token with `workflows`).

Gates, all read from results that already exist:

- `require-proven` (default on): the fresh composition must be what the
  composed branch holds right now, same base commit and same PR heads, read
  from the branch tip's `base:` line and `Composed:` trailers. Otherwise what
  lands is not what was tested.
- `require-approved`: every landing PR has an approving review and no
  request for changes (GitHub), or is approved per the project rules (GitLab).
- `checks`, default `require-passed`: a head that is not green excludes its
  PR. Landing never falls back to an older commit the way composing does.

Make it a button. [`examples/land.yml`](examples/land.yml) is a
`workflow_dispatch` workflow with a dry-run tick box that defaults to on, so
the first press reports what would land. On GitLab the component adds a
`when: manual` job to the default branch's pipeline, dry run by default.
Outputs: `landed`, `sha`, `included`, `reason`, `result`.

## Not included

- Cargo, Go module and other lockfile resolvers. `custom:` covers them.

## License

MIT.
