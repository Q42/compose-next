// Reporting: label skipped PRs and tell them why, once per head SHA. Shared
// mechanics; each flow supplies its own API calls and wording.
//
// A skipped PR is invisible unless someone says so: its checks are green,
// its branch is fine, and the only symptom is that its changes never appear
// on the environment. This runs after the branch is pushed, every call is
// best-effort, and whatever fails is retried by the next run. Label and
// comment are checked independently: adding the label first and only then
// commenting made a comment that failed right after a successful label-add
// look "already notified" forever. The marker keys on the PR's head SHA
// only, never base's: the caller runs on every push to base, and a marker
// that moved with base would re-notify a PR sitting in the same unfixed
// conflict on every push. Held PRs get nothing: the check is already on them.
import type { ComposeResult, Logger, Skipped } from './types.js';

export interface ReportApi {
  hasLabel(n: number, label: string): Promise<boolean>;
  addLabel(n: number, label: string): Promise<void>;
  removeLabel(n: number, label: string): Promise<void>;
  /** Recent comment bodies, newest first. */
  comments(n: number): Promise<string[]>;
  comment(n: number, body: string): Promise<void>;
}

export function marker(label: string, sha: string): string {
  return `<!-- compose-next:${label}:head=${sha} -->`;
}

export function conflictLabelFor(labels: string[], explicit: string): string {
  return explicit.trim() || `${labels[0] ?? 'compose'}-conflict`;
}

export interface Wording {
  prefix: '#' | '!';
  noun: 'pull request' | 'merge request';
}

/** The human half of the notice; the advice has to match the cause. */
export function conflictBody(s: Skipped, branch: string, base: string, w: Wording): string {
  const head = `### Not on \`${branch}\` — \`${s.sha.slice(0, 7)}\` does not merge cleanly\n\n` +
    `\`${branch}\` is recomputed as \`${base}\` plus every open ${w.noun} carrying a composing label. ` +
    `This one was skipped, so its changes are **not** there; the rest of the queue is unaffected.\n\n`;
  if (s.conflicts.length === 0) {
    return head + 'The merge failed without reporting a conflicting path (the head may not have been fetchable). Push again to retry.\n\nThe label is removed automatically once it merges.';
  }
  const others = [...new Set(s.conflicts.flatMap((c) => c.with))].filter((x) => x !== base);
  const paths = s.conflicts.map((c) => `\n- \`${c.path}\` — with ${c.with.map((x) => (x === base ? `\`${base}\`` : x)).join(', ')}`).join('');
  const advice = others.length === 0
    ? `Rebase onto \`${base}\` and push to retry.`
    : `The numbered ${w.noun}s above are in the queue ahead of this one, so rebasing onto \`${base}\` alone will not clear those conflicts — resolve against their branches, or wait for them to land, then rebase and push to retry.`;
  return `${head}Conflicting paths:\n${paths}\n\n${advice}\n\nThe label is removed automatically once it merges.`;
}

/** Returns how many PRs could not be updated. */
export async function report(api: ReportApi, r: ComposeResult, label: string, w: Wording, log: Logger): Promise<number> {
  let failures = 0;
  const attempt = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      failures++;
      log(`warning: ${what} (${(e as Error).message}); the next run retries`);
    }
  };
  for (const i of r.included) {
    await attempt(`${w.prefix}${i.number}: could not clear ${label}`, async () => {
      if (await api.hasLabel(i.number, label)) {
        await api.removeLabel(i.number, label);
        log(`${w.prefix}${i.number}: cleared ${label}`);
      }
    });
  }
  for (const s of r.skipped) {
    await attempt(`${w.prefix}${s.number}: could not add ${label}`, async () => {
      if (!(await api.hasLabel(s.number, label))) {
        await api.addLabel(s.number, label);
        log(`${w.prefix}${s.number}: labelled ${label}`);
      }
    });
    await attempt(`${w.prefix}${s.number}: could not comment`, async () => {
      const m = marker(label, s.sha);
      if ((await api.comments(s.number)).some((b) => b.includes(m))) return;
      await api.comment(s.number, `${conflictBody(s, r.branch, r.base, w)}\n\n${m}`);
      log(`${w.prefix}${s.number}: commented on ${s.sha.slice(0, 7)}`);
    });
  }
  return failures;
}
