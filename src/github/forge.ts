// GitHub: listing, check state, labels and comments through octokit.
import type { getOctokit } from '@actions/github';
import type { ReportApi } from '../core/report.js';
import type { Candidate, CheckState } from '../core/types.js';

export type Octokit = ReturnType<typeof getOctokit>;

export interface GitHubForgeOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  /** Check names that never count (the inclusion check itself). */
  ignoredChecks: string[];
}

/**
 * Open PRs carrying the label. The issues endpoint filters by label (one
 * label per call: a comma list is AND); each hit is then fetched as a PR for
 * its head SHA and whether it comes from a fork.
 */
export async function listCandidates(o: GitHubForgeOptions, label: string): Promise<Candidate[]> {
  const issues = await o.octokit.paginate(o.octokit.rest.issues.listForRepo, { owner: o.owner, repo: o.repo, state: 'open', labels: label, per_page: 100 });
  const out: Candidate[] = [];
  for (const issue of issues) {
    if (!issue.pull_request) continue;
    const { data: pr } = await o.octokit.rest.pulls.get({ owner: o.owner, repo: o.repo, pull_number: issue.number });
    out.push({
      number: pr.number,
      sha: pr.head.sha,
      title: pr.title,
      url: pr.html_url,
      fork: (pr.head.repo?.full_name ?? '') !== `${o.owner}/${o.repo}`,
    });
  }
  return out;
}

export interface CheckLike {
  name: string;
  /** completed | in_progress | queued | … */
  status: string;
  /** success | failure | neutral | cancelled | skipped | timed_out | action_required | stale | null */
  conclusion: string | null;
}

/**
 *   passed   every check run and commit status succeeded (neutral/skipped ok)
 *   failed   a check run concluded `failure`, or a status is failure/error
 *   pending  something has not concluded yet, or concluded cancelled/stale/…
 *   unknown  no checks at all, or the API could not be read (null inputs)
 */
export function stateFromChecks(runs: CheckLike[] | null, statuses: CheckLike[] | null, ignored: string[]): CheckState {
  if (runs === null && statuses === null) return { state: 'unknown', checks: [] };
  const all = [...(runs ?? []), ...(statuses ?? [])].filter((c) => !ignored.includes(c.name));
  const ok = (c: CheckLike) => c.conclusion === 'success' || c.conclusion === 'neutral' || c.conclusion === 'skipped';
  const notOk = all.filter((c) => !ok(c)).map((c) => c.name);
  if (all.some((c) => c.conclusion === 'failure')) return { state: 'failed', checks: notOk };
  if (all.length === 0) return { state: 'unknown', checks: [] };
  if (all.every((c) => c.status === 'completed' && ok(c))) return { state: 'passed', checks: [] };
  return { state: 'pending', checks: notOk };
}

export async function checkState(o: GitHubForgeOptions, c: Candidate): Promise<CheckState> {
  let runs: CheckLike[] | null = null;
  let statuses: CheckLike[] | null = null;
  try {
    const data = await o.octokit.paginate(o.octokit.rest.checks.listForRef, { owner: o.owner, repo: o.repo, ref: c.sha, per_page: 100 });
    runs = data.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion }));
  } catch {
    /* unreadable */
  }
  try {
    const { data } = await o.octokit.rest.repos.getCombinedStatusForRef({ owner: o.owner, repo: o.repo, ref: c.sha });
    statuses = data.statuses.map((s) => ({
      name: s.context,
      status: 'completed',
      conclusion: s.state === 'success' ? 'success' : s.state === 'pending' ? null : 'failure',
    }));
  } catch {
    /* unreadable */
  }
  return stateFromChecks(runs, statuses, o.ignoredChecks);
}

/**
 * Approved: at least one APPROVED review and no CHANGES_REQUESTED, counting
 * only each reviewer's latest review (a later approval supersedes an earlier
 * request for changes, and vice versa).
 */
export async function approved(o: GitHubForgeOptions, n: number): Promise<boolean> {
  const reviews = await o.octokit.paginate(o.octokit.rest.pulls.listReviews, { owner: o.owner, repo: o.repo, pull_number: n, per_page: 100 });
  const latest = new Map<string, string>();
  for (const r of reviews) {
    if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED') latest.set(r.user?.login ?? String(r.id), r.state);
  }
  const states = [...latest.values()];
  return states.includes('APPROVED') && !states.includes('CHANGES_REQUESTED');
}

export function reportApi(o: GitHubForgeOptions): ReportApi {
  const base = { owner: o.owner, repo: o.repo };
  return {
    async hasLabel(n, label) {
      const { data } = await o.octokit.rest.issues.get({ ...base, issue_number: n });
      return data.labels.some((l) => (typeof l === 'string' ? l : l.name) === label);
    },
    async addLabel(n, label) {
      // Creates the label on first use; a PR edit by name would not.
      await o.octokit.rest.issues.addLabels({ ...base, issue_number: n, labels: [label] });
    },
    async removeLabel(n, label) {
      await o.octokit.rest.issues.removeLabel({ ...base, issue_number: n, name: label });
    },
    async comments(n) {
      const data = await o.octokit.paginate(o.octokit.rest.issues.listComments, { ...base, issue_number: n, per_page: 100 });
      return data.map((c) => c.body ?? '').reverse();
    },
    async comment(n, body) {
      await o.octokit.rest.issues.createComment({ ...base, issue_number: n, body });
    },
  };
}
