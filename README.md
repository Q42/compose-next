# compose-next

A GitHub Action that recomputes one branch as your base branch **plus every
open pull request carrying a label**, so a shared environment (staging, dev,
preview) can run several PRs at once without them overwriting each other.

Label a PR → it is on the branch. Remove the label, close it, or merge it →
it is gone. Nothing else to do.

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

The action composes and reports. Deploying the branch is yours: a job that
checks out the composed commit, or a separate workflow on `push: branches:
[staging]`. See [`examples/compose.yml`](examples/compose.yml) for a complete
workflow with the inclusion check and a deploy job.

## Why

Every PR deploying itself to the shared environment means the last pipeline
to finish wins. Two people testing two features overwrite each other, and a
dependency-bump PR that touches a lockfile wipes the whole environment.
Composing removes the race by removing the racers: one branch, one writer,
one deploy. What is on the environment is exactly the set of labels, and it
is answerable by looking at the labels instead of at pipeline timings.

It is like a merge train, except that evaluation shifts left while review —
usually the bottleneck — is still happening.

## How it works

Each run:

1. Lists open PRs carrying any of `labels`, **ascending PR number**. Oldest
   first, so a long-lived PR is not displaced by a newcomer and the order is
   obvious to everyone.
2. In a scratch worktree at `origin/<base>`, `git merge --no-ff` each PR's
   `refs/pull/<n>/head` in turn.
3. A PR that does not merge is **skipped**: recorded with the conflicting
   paths and which earlier PR (or base) each clashes with, and the queue
   carries on without it.
4. Replaces `.github/workflows` with base's copy, and takes the resulting
   **tree**.
5. Compares it with the branch's current tree. **Equal → stop.** No push, no
   deploy.
6. Otherwise writes **one commit** with that tree (parent: the previous tip)
   and pushes it with `--force-with-lease`.
7. Labels and comments on whatever was skipped — after the push, best-effort.

### Design decisions, and where they come from

This action distils three in-house implementations: a bash/GitHub Actions
one for a Kubernetes platform's staging cluster, a smaller one for a hackday
project's preview environment, and a Go/GitLab one (`compute-next`) for a
micro-service monorepo. Each learned something the others had not. The rules
below are what survived all three.

**The branch is derived and disposable.** Every run rebuilds it from scratch.
Unlabelling, closing and merging are not separate cases: the next listing
simply no longer returns the PR. Never push to it by hand; the next run
overwrites it.

**Composing never blocks deploying.** A PR that does not merge is a normal
outcome, not an error. An empty queue composes to a mirror of base, which is
a perfectly deployable result. A failed listing composes as a mirror and the
next run retries. Reporting (labels, comments) happens *after* the push and
is best-effort, so an API hiccup cannot be what stops the environment from
updating. The one fatal outcome is being unable to push the branch at all,
because deploying a stale branch would silently ship content nobody asked for.
If composing itself crashes, the action pushes a mirror of base instead
(`mirrored: true`): an environment tracking base is wrong, one silently stuck
on a composition whose PRs have since changed is worse.

**Push on tree change, not on queue change.** Idempotence is a tree
comparison: same labels, same base, same tree, no push. That is what makes it
affordable to run on every event (and a daily backstop) rather than guessing
when a recompute is needed. Identical compositions produce identical trees
(the commit message is the only thing that differs, and it is not pushed when
the tree did not change).

**Append, don't force-push a fresh history.** Each run adds one commit on the
previous tip, so every push is a fast-forward. Three things fall out of that:
`git log <branch>` is a permanent audit trail of what was deployed when and
which PRs were in it; GitHub's `paths:` filters on the branch's push event
see exactly the delta between two compositions, including a PR dropping out
(which shows up as a change *back to* base's content, so its services
redeploy instead of going stale); and `--force-with-lease` on the tip the
run read turns a concurrent run into a loud failure instead of one silently
discarding the other's composition.

**…except when `GITHUB_TOKEN` would refuse.** `GITHUB_TOKEN` cannot push a
commit that changes anything under `.github/workflows` relative to its
parent. The composed tree always carries base's workflows, so the one moment
that diff is non-empty is when base's workflows changed since the previous
composition. The action detects that and re-roots the commit on base for that
run. Both tokens therefore work; a PAT or App token with `workflows`
permission just never re-roots.

**Real merges, published as one parentless commit.** Merges happen with
`--no-ff` in a scratch worktree, so a PR stacked on another queued PR merges
as just the difference between them — git finds the right merge base. (The
squash-based implementation hit this first: a squash records no parent, so a
stacked PR re-applied its parent's changes onto lines it had already changed
and conflicted with itself. It fixed that by detecting included ancestors and
running `git merge-recursive` with those heads as bases. Real merges make the
special case unnecessary.) Only the resulting tree is published, so the
branch never carries PR history and a PR's commits never become ancestors of
anything.

**Workflows always come from base.** A labelled PR can change *what* the
composed branch builds, never *what the workflows that build it do*. Combined
with `pull_request_target` (below) this is what makes it safe to label a PR
from someone you do not fully trust yet. Conflicts in workflow files
therefore never skip a PR: they are resolved to base's copy, which is what
ends up in the tree anyway.

**Conflicts are attributed.** A skipped PR's comment names each conflicting
path and whether it clashes with base or with a specific queued PR, because
the advice differs: a conflict with base clears by rebasing; a conflict with
PR #12 does not, and rebasing onto base would just hit it again. The composer
records which files each merged PR changed to answer that.

**Notify once per head SHA.** The conflict comment carries an HTML marker
with the PR's head SHA. Re-observing the same conflict on the same commit
says nothing; pushing a new commit that still conflicts earns a new comment.
The marker deliberately does not include base's SHA: the workflow runs on
every push to base, and a PR sitting in the same unfixed conflict would be
re-notified on each one. Label and comment are checked and retried
independently — an earlier version added the label and then commented, so a
comment that failed right after a successful label-add looked "already
notified" forever.

**Held is not skipped.** With `hold-on-failed-checks`, a PR whose own checks
failed is left out but gets no label and no comment: the conflict label means
"does not merge", and a red check is already visible on the PR. Only a
conclusive `failure` counts. Pending, cancelled, neutral and skipped have not
said anything, and treating "not success" as broken would drop a PR off the
environment on every push and re-add it minutes later. What this cannot catch
is two individually green PRs that break each other — a semantic conflict,
not a git one. Then the composed build fails, the environment keeps the
previous composition, and `git log <branch>` names the PRs to suspect.

**Generated files are not conflicts.** A checked-in generated file is a
function of every merged PR's sources, and a merge can only ever pick one
side of it, so there is nothing for a human to decide. `generated-paths`
resolves such conflicts to base's copy and lets the PR in. The constraint is
real: whatever builds the composed branch *must* regenerate those files,
otherwise the branch serves base's copy while claiming the PR is included. It
is a declaration about your build, not a convenience. Lockfiles usually do
not qualify. (The better fix, where possible, is to stop committing the file
and build it in the pipeline: nothing to merge, nothing to conflict.)

**Forks are out by default.** Whatever deploys the composed branch builds and
runs that code with your credentials. `include-forks: true` opts in.

**Every network call retries.** A transient blip on a fetch, listing or push
used to fail an entire compose, and through `needs:` the deploy behind it.

### What triggers a recompute

GitHub starts no workflow for a label change made with `GITHUB_TOKEN`, which
is exactly why applying the conflict label does not re-trigger the action.
For everything else, the events are:

| Event | Covers |
| ----- | ------ |
| `pull_request_target: labeled` / `unlabeled` | the label itself |
| `pull_request_target: synchronize` (labelled PRs) | a push to a queued PR |
| `pull_request_target: closed` (labelled PRs) | a queued PR closing or merging |
| `push: main` | the base moved |
| `schedule` | backstop for a missed webhook |
| `workflow_dispatch` | by hand |

Gate the job with an `if:` on the label name so unrelated PR events skip it;
a skipped job reads as Skipped on the PR instead of a misleading green. See
the example.

### Security

Run the compose job on **`pull_request_target`**, not `pull_request`. The
workflow definition then always comes from base, regardless of what any PR
branch contains, and the job gets a write token. The action never checks out
or executes PR code in that job — only git merges and `gh` calls — and its
own scripts come from this action's repository, not from the composed tree.
Three things together keep a labelled PR from escalating:

- the workflow file runs from base (`pull_request_target`);
- the composed tree's `.github/workflows` is base's, so whatever workflow
  runs *on* the composed branch is base's too;
- nothing executes from the composed tree in the job that holds the write
  token.

The jobs that build and deploy the composed branch **do** run every labelled
PR's code. Give them a read-only token, and put them behind a GitHub
Environment with required reviewers if labelling alone is not enough of a
gate for your repository.

### Inclusion check

`pull_request_target` attaches the workflow's jobs to the PR that triggered
it, so a green compose next to a quiet skip would read as "this PR is
staged" when it is not. The `this-pr-status` output drives a separate job
that fails when a labelled PR was left out: `included`, `skipped`, `held`,
`missing` (the labelled-PR listing is a search and can lag behind a fresh
label; re-run) or `compose-failed`. If you use `hold-on-failed-checks`, list
that job's name in `ignored-checks`, or a PR that was once skipped would be
held forever by its own red inclusion check.

## Inputs

| Input | Default | |
| ----- | ------- | - |
| `labels` | `compose` | Comma-separated; a PR carrying ANY of them is composed. |
| `branch` | `compose` | The branch to (re)write. |
| `base` | `main` | The branch to compose onto. |
| `token` | `github.token` | Lists PRs, pushes, labels, comments. Pass the same one to `actions/checkout`. |
| `include-forks` | `false` | Compose PRs from forks too. |
| `generated-paths` | | Paths whose conflicts resolve to base's copy. Read the caveat above. |
| `hold-on-failed-checks` | `false` | Leave out PRs with a failed check run or commit status. |
| `ignored-checks` | | Check names `hold-on-failed-checks` ignores. |
| `empty-queue` | `mirror` | `mirror` keeps the branch as a copy of base; `delete` removes it. |
| `conflict-label` | `<first label>-conflict` | Applied to skipped PRs; created on first use. |
| `report` | `true` | Label and comment on skipped PRs. |
| `dry-run` | `false` | Compose and report what would happen; push, label and comment on nothing. |
| `git-user-name` / `git-user-email` | github-actions[bot] | Committer of the composed commit. |

## Outputs

| Output | |
| ------ | - |
| `changed` | `true` when the composed tree differs from what the branch held. Gate your deploy on it. |
| `pushed` | `true` when the branch was pushed this run. |
| `deleted` | `true` when the branch was deleted (`empty-queue: delete`). |
| `mirrored` | `true` when composing failed and the branch was set to a mirror of base. |
| `sha` | The composed commit. Check this out to build and deploy. |
| `tree` | The composed tree SHA. |
| `included` / `skipped` / `held` | Comma-separated PR numbers. |
| `this-pr-status` | For PR events: `included`, `skipped`, `held`, `missing`, `compose-failed`. |
| `result` | The whole result as one line of JSON: |

```json
{
  "branch": "staging", "base": "main", "base_sha": "…", "tree": "…", "commit": "…",
  "changed": true, "pushed": true, "deleted": false, "mirrored": false,
  "included": [{"number": 12, "sha": "…", "title": "…", "url": "…"}],
  "skipped":  [{"number": 13, "sha": "…", "title": "…", "url": "…",
                "conflicts": [{"path": "app.ts", "with": ["#12"]},
                              {"path": "go.mod", "with": ["main"]}]}],
  "held":     [{"number": 14, "sha": "…", "title": "…", "url": "…", "checks": ["lint"]}]
}
```

The run's step summary lists the same thing, one line per PR, so "why isn't
my PR on the branch?" is answerable from the run and not only from the PR's
labels. The composed commit's message records it permanently.

## Deploying the composed branch

Two patterns:

- **Same workflow.** A `deploy` job with `needs: compose`, `if:
  needs.compose.outputs.changed == 'true'`, that checks out
  `needs.compose.outputs.sha`. Simplest; the example does this.
- **Separate workflow** on `push: branches: [staging]`. Use this when your
  deploy already has path filters: every push is a fast-forward, so `paths:`
  compares the previous composition with this one.

Either way, this must be the *only* thing that deploys to that environment.
A per-PR deploy or a bare-base deploy would race it, and whichever finished
last would win.

Content-addressed image tags (a hash of the build inputs rather than the
commit) pair well with this: most of a composed tree is byte-identical to
something already built, and such a build becomes a no-op for everything the
composition did not actually change.

## Running it locally

Needs `git`, `gh` (authenticated) and `jq`, from a clone with `origin` set.

```bash
GITHUB_REPOSITORY=you/repo COMPOSE_LABELS=staging COMPOSE_BRANCH=staging \
COMPOSE_DRY_RUN=true bash compose.sh && jq . compose-result.json
```

`COMPOSE_DRY_RUN=true` pushes, labels and comments on nothing. The tests
(`bash test/run.sh`) run the scripts against real git repositories with a
stubbed `gh`; no network.

## Not included (yet)

- **Landing**: fast-forwarding base to the composed tip once it has proven
  itself, closing every included PR as merged. The composition mechanism had
  to be solid before anything landed on top of it; this is the natural next
  step and a separate action.
- **Merge drivers** for lockfiles. Two dependency-bump PRs touching the same
  lockfile will usually conflict and the second is skipped — the likeliest
  source of conflict-label noise. `generated-paths` covers the case where
  your build regenerates the file; a real merge driver would cover the rest.

## License

MIT.
