# Specification

The contract both flows implement. `github/` (composite action, `gh`) and
`gitlab/` (CI/CD component, `curl`) are written separately, with no shared
code, and kept in sync against this document. Each rule names the test that
pins it; a test name appears in both `github/test/run.sh` and
`gitlab/test/run.sh` unless the rule is forge-specific.

"PR" below means pull request or merge request.

## Composition

| # | Rule | Test |
| - | ---- | ---- |
| C1 | The branch is base plus every open PR carrying any configured label, merged in ascending number. | `test_independent_prs_all_merge`, `test_multiple_labels_union_oldest_first` |
| C2 | Labels are OR'd. One listing per label; a PR with several labels is composed once. | `test_multiple_labels_union_oldest_first` |
| C3 | Merges are real `--no-ff` merges in a scratch worktree. A PR stacked on an included PR merges as their difference. | `test_stacked_prs_merge_as_their_difference` |
| C4 | Only the resulting tree is published: one commit, no PR commit becomes an ancestor. | `test_independent_prs_all_merge` (commit count) |
| C5 | The commit's parent is the previous tip. Every push is a fast-forward; a PR leaving the queue shows in the branch's diff as a change back to base. | `test_dropping_a_pr_returns_the_tree_to_base_as_a_fast_forward` |
| C6 | Push only when the tree changed. Same queue, same base, no push. | `test_same_queue_pushes_nothing` |
| C7 | An empty queue composes to base's tree (`empty-queue: mirror`) or deletes the branch (`delete`). | `test_dropping_a_pr_returns_the_tree_to_base_as_a_fast_forward`, `test_empty_queue_delete_mode` |
| C8 | Fork PRs are excluded unless `include-forks`. Excluded is neither included nor skipped. | `test_fork_prs_are_excluded_by_default` |
| C9 | The push leases on the tip the run read. | `test_push_never_logs_the_token` (GitLab), lease in both `push_branch` |
| C10 | `dry-run` pushes, labels and comments on nothing and still reports the queue. | `test_dry_run_pushes_nothing` |
| C11 | The commit message records base, every included PR, every skipped PR with its conflicts, every held PR, and the run. | `test_independent_prs_all_merge` |

## Conflicts

| # | Rule | Test |
| - | ---- | ---- |
| K1 | A PR that does not merge is skipped; the queue continues. | `test_conflict_is_skipped_and_attributed` |
| K2 | Each conflicting path is attributed to the included PRs that changed it, or to base when none did. | `test_conflict_is_skipped_and_attributed`, `test_conflict_with_base_alone_is_attributed_to_base` |
| K3 | A head that cannot be fetched is skipped with no conflict attribution, not fatal. | `test_unfetchable_pr_is_skipped_not_fatal` |
| K4 | `generated-paths`: a conflict confined to declared paths resolves each declared path, whole, to base's copy. Any other conflicting path still skips the PR. | `test_generated_path_conflicts_resolve_to_base`, `test_generated_path_does_not_hide_real_conflicts` |
| K5 | `merge-drivers` rules (`<pattern> <driver>`, gitattributes syntax) live in `info/attributes`, never the tree. | `test_custom_resolver_comes_from_base_tree` |
| K6 | `union`, `sorted-union` run as git merge drivers during the merge. | `test_union_driver`, `test_sorted_union_driver` |
| K7 | `base`, `lockfile-npm`, `lockfile-pnpm`, `lockfile-yarn`, `custom:<path>` run after the merge stopped, on the worktree, where other paths are already merged. | `test_base_driver_per_file`, `test_lockfile_resolver_runs_the_tool_on_the_merged_worktree` |
| K8 | A custom resolver is read from base's tree before any PR is merged. | `test_custom_resolver_comes_from_base_tree` |
| K9 | A failing resolver skips the PR; the conflict is reported as usual. | `test_failing_resolver_skips_the_pr` |
| K10 | An unknown driver name fails the run before anything is pushed. | `test_unknown_driver_fails_fast` |

## Checks

| # | Rule | Test |
| - | ---- | ---- |
| H1 | `checks` is `ignore` (default), `hold-failed` or `require-passed`; anything else fails before pushing. The state of a head is `passed`, `failed`, `pending` or `unknown` (GitHub: check runs + commit statuses; GitLab: head pipeline, matched on SHA). | `test_failed_checks_hold_a_pr_back` |
| H2 | `hold-failed` holds only `failed`. Pending and unknown compose. | `test_failed_checks_hold_a_pr_back` |
| H3 | `require-passed` composes only `passed`. A not-passed head whose PR was composed last time is composed at that previous commit instead (`stale: true`, `head`, `head_state`), so a push never undeploys a PR. With no previous commit it is held. | `test_require_passed_holds_without_a_previous_green_commit`, `test_require_passed_keeps_the_last_green_commit_while_a_newer_one_is_checked` |
| H4 | A head that was itself composed last time stays composed whatever its checks say now. | `test_require_passed_keeps_a_recomposed_commit_whose_checks_rerun` |
| H5 | A previous commit that can no longer be fetched holds the PR; it is not reported as a conflict. | `test_require_passed_holds_when_the_previous_commit_is_unreachable` |
| H6 | Held is recorded separately from skipped and gets no label and no comment. | report tests |
| H7 | Memory lives in the composed commit's message, as `Composed: #<n> <sha>[ since <commit>]` trailers (`!<n>` on GitLab). Nothing is added to the tree. `since` is the composition a commit first appeared in. | `test_require_passed_keeps_the_last_green_commit_while_a_newer_one_is_checked` |
| H8 | GitHub only: `ignored-checks` names checks that never count (for the inclusion check itself). | `test_failed_checks_hold_a_pr_back` |
| H9 | GitLab only: the MR named in `COMPOSE_RECONCILE_REASON` is waited for, up to `pipeline-wait` seconds, while pending. Its pipeline is still running when it requests a reconcile, because the request job is part of it. | `test_reconcile_requester_waits_for_its_own_pipeline` |

## Reporting

| # | Rule | Test |
| - | ---- | ---- |
| R1 | Reporting runs after the push. A reporting failure never fails the run; the next run retries. | `test_run_falls_back_to_mirror_and_reports` (GitLab), `continue-on-error` in action.yml |
| R2 | Skipped PRs get the conflict label (`<first label>-conflict` unless set) and one comment per head SHA, with a marker keyed on that SHA. | `test_report_labels_and_comments_once_per_head` |
| R3 | Label and comment are checked independently. | `test_report_labels_and_comments_once_per_head` |
| R4 | The comment names each path and its culprit and gives advice that matches: rebase for base, resolve-or-wait for a queued PR. | `test_report_names_the_queue_pr_in_the_comment` (GitHub), `test_report_labels_and_comments_once_per_head` (GitLab) |
| R5 | An included PR carrying the conflict label loses it. | `test_report_labels_and_comments_once_per_head` |
| R6 | The run prints one line per PR and the outcome (pushed, unchanged, mirrored, deleted). | step summary (GitHub), `test_run_falls_back_to_mirror_and_reports` (GitLab) |

## Failure

| # | Rule | Test |
| - | ---- | ---- |
| F1 | A failed listing composes without that label's PRs and warns. | (unstubbed listing path) |
| F2 | If composing crashes, the branch is set to base's tree, appended on the current tip, `mirrored: true`, and reporting is skipped. | `test_mirror_fast_forwards_to_base`, `test_run_falls_back_to_mirror_and_reports` (GitLab) |
| F3 | Being unable to push is fatal. | `test_push_never_logs_the_token` (GitLab) |
| F4 | Network calls retry. | `retry` in both `lib.sh` |
| F5 | The token never appears in output. | `test_push_never_logs_the_token` (GitLab); GitHub pushes with checkout's credential helper |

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
| CI config in the composed tree | `.github/workflows` always replaced with base's. `GITHUB_TOKEN` cannot push workflow changes, and the composed branch's workflows must not come from a PR. When base's workflows changed since the last composition the commit is re-rooted on base (`test_reroots_when_base_workflows_change`); conflicts there never skip a PR (`test_workflow_conflicts_never_skip_a_pr`, `test_workflows_always_come_from_base`). | Not restored (`test_ci_config_is_not_restored_from_base`). `.gitlab-ci.yml` can include files from anywhere, and an MR pipeline already runs the MR's own config. Always appends (`test_always_appends_even_when_base_ci_config_changes`). |
| Triggers | `pull_request_target` label/sync/close events, push to base, schedule, dispatch. Label changes by `GITHUB_TOKEN` start no workflow. | No label events. Push to base, a trigger job from MR pipelines, and a schedule (required). |
| Write token | `GITHUB_TOKEN` in a `pull_request_target` job; the workflow file comes from base. | A protected project access token, so it is absent from MR pipelines, which run the MR's own config. The request job carries only a trigger token. |
| Per-PR status | `this-pr-status` output and an inclusion check job on the PR. | None; the label and comment are the signal. |
| Check signal | check runs + commit statuses for the head SHA; `ignored-checks` | head pipeline status for the head SHA; waits for the reconcile requester |
| Fork detection | `isCrossRepository` | `source_project_id != CI_PROJECT_ID` |
| Push auth | checkout's credential helper | `COMPOSE_PUSH_URL` with the token; output scrubbed |
