// Land: fast-forward base to the composition once it has proven itself.
//
// The landing commit has base's tip and EVERY included PR head as parents,
// and the freshly composed tree as its tree. Every PR head thereby becomes
// an ancestor of base, so the forge closes the PRs as merged by itself: no
// squash, no rewritten history, and `git log --first-parent base` shows one
// commit per landing. Nothing is restored from base here — a landing is a
// real merge, so a PR's workflow changes land with it.
//
// Gates, all read from results that already exist:
//   require-proven    the fresh composition must be what the composed branch
//                     currently holds: same base SHA, same PR heads (from the
//                     branch tip's `base:` line and `Composed:` trailers).
//                     Otherwise what gets landed is not what was tested.
//   require-approved  every included PR approved (forge-defined).
//   checks            as for composing, but a head that is not green excludes
//                     the PR rather than landing an older commit of it.
import { compose, type ComposeOptions } from './compose.js';
import { git, pushBranch, rev } from './git.js';
import { parseBaseSha, parsePrevious } from './message.js';
import type { Held, Included, Skipped } from './types.js';

export interface LandForge {
  approved(number: number): Promise<boolean>;
}

export interface LandOptions extends Omit<ComposeOptions, 'emptyQueue' | 'restoreFromBase' | 'rerootWhenRestoredPathsChange' | 'allowStale'> {
  requireProven: boolean;
  requireApproved: boolean;
  landForge: LandForge;
}

export interface LandResult {
  base: string;
  base_sha: string;
  tree: string;
  commit: string;
  landed: boolean;
  /** Why nothing landed, when it did not. */
  reason: string;
  included: Included[];
  skipped: Skipped[];
  held: Held[];
  unapproved: number[];
}

const short = (sha: string) => sha.slice(0, 7);

export async function land(o: LandOptions): Promise<LandResult> {
  const { log, prefix } = o;
  // Compose fresh, without pushing anything: dryRun builds the tree and
  // leaves the fetched PR heads in the repository for the landing commit.
  const fresh = await compose({ ...o, emptyQueue: 'mirror', dryRun: true, restoreFromBase: [], rerootWhenRestoredPathsChange: false, allowStale: false });
  const result = (landed: boolean, reason: string, commit = '', unapproved: number[] = []): LandResult => ({
    base: o.base, base_sha: fresh.base_sha, tree: fresh.tree, commit, landed, reason, included: fresh.included, skipped: fresh.skipped, held: fresh.held, unapproved,
  });

  if (fresh.included.length === 0) {
    log('nothing to land: no pull request composes');
    return result(false, 'nothing to land');
  }

  if (o.requireProven) {
    const tip = await rev(o.repo, `refs/remotes/origin/${o.branch}`);
    if (!tip) return result(false, `${o.branch} does not exist, so nothing has been proven`);
    const body = await git(o.repo, ['log', '-1', '--format=%B', tip]);
    const provenBase = parseBaseSha(body);
    const proven = parsePrevious(body, prefix, tip);
    const problems: string[] = [];
    if (provenBase !== fresh.base_sha) problems.push(`${o.base} moved since ${o.branch} was composed (${short(provenBase) || 'unknown'} → ${short(fresh.base_sha)})`);
    for (const i of fresh.included) {
      const p = proven.get(i.number);
      if (!p) problems.push(`${prefix}${i.number} is not on ${o.branch}`);
      else if (p.sha !== i.sha) problems.push(`${prefix}${i.number} is on ${o.branch} at ${short(p.sha)}, not ${short(i.sha)}`);
    }
    for (const n of proven.keys()) {
      if (!fresh.included.some((i) => i.number === n)) problems.push(`${prefix}${n} is on ${o.branch} but would not land`);
    }
    if (problems.length) {
      for (const p of problems) log(`not proven: ${p}`);
      return result(false, `not proven: ${problems.join('; ')}`);
    }
  }

  if (o.requireApproved) {
    const unapproved: number[] = [];
    for (const i of fresh.included) {
      if (!(await o.landForge.approved(i.number))) unapproved.push(i.number);
    }
    if (unapproved.length) {
      const list = unapproved.map((n) => `${prefix}${n}`).join(', ');
      log(`not approved: ${list}`);
      return result(false, `not approved: ${list}`, '', unapproved);
    }
  }

  const lines = [
    `Land ${fresh.included.map((i) => `${prefix}${i.number}`).join(' + ')} onto ${o.base}`,
    '',
    `base: ${o.base}@${fresh.base_sha}`,
    'landed:',
    ...fresh.included.map((i) => `  - ${prefix}${i.number} ${i.title} (${short(i.sha)})`),
  ];
  if (fresh.skipped.length) lines.push('not landed (does not merge cleanly):', ...fresh.skipped.map((s) => `  - ${prefix}${s.number} ${s.title} (${short(s.sha)})`));
  if (fresh.held.length) lines.push('not landed (checks not passed):', ...fresh.held.map((h) => `  - ${prefix}${h.number} ${h.title} (${short(h.sha)})`));
  if (o.run) lines.push('', `landed by ${o.run}`);
  lines.push('', ...fresh.included.map((i) => `Landed: ${prefix}${i.number} ${i.sha}`));

  const parents = [fresh.base_sha, ...fresh.included.map((i) => i.sha)].flatMap((p) => ['-p', p]);
  const commit = await git(o.repo, ['commit-tree', fresh.tree, ...parents, '-m', lines.join('\n') + '\n']);

  if (o.dryRun) {
    log(`would land ${short(commit)} onto ${o.base} (dry run)`);
    return result(false, 'dry run', commit);
  }
  // Leased on the base tip the composition used: if base moved in between,
  // this fails instead of landing something composed against an older base.
  await pushBranch(o.repo, o.pushRemote, o.base, commit, fresh.base_sha, o.retryPauseMs, o.secrets);
  log(`landed ${short(commit)} onto ${o.base}`);
  return result(true, 'landed', commit);
}

export function landSummaryLines(r: LandResult, prefix: '#' | '!'): string[] {
  const lines = [`Landing onto ${r.base}@${short(r.base_sha)}`];
  for (const i of r.included) lines.push(`  lands      ${prefix}${i.number} (${short(i.sha)}) ${i.title}`);
  for (const s of r.skipped) lines.push(`  not landed ${prefix}${s.number} (${short(s.sha)}) ${s.title} — does not merge cleanly`);
  for (const h of r.held) lines.push(`  not landed ${prefix}${h.number} (${short(h.sha)}) ${h.title} — checks ${h.status ?? h.state}`);
  lines.push(r.landed ? `  landed ${short(r.commit)}` : `  not landed — ${r.reason}`);
  return lines;
}
