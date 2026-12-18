// The composed commit's message: the audit trail for what was on the branch
// when, and — as `Composed:` trailers — the memory the next run reads back.
// `git log <branch>` answers "what was deployed at 14:03 and which PRs were
// in it", so every decision is recorded here, not only in a job log that
// expires. Kept in the message rather than a file in the tree, so an empty
// queue is byte-identical to base and nothing extra ever lands anywhere.
import type { Held, Included, Skipped } from './types.js';

export interface Previous {
  sha: string;
  /** The composition this commit first appeared in. */
  since: string;
}

const short = (sha: string) => sha.slice(0, 7);

/** Trailers `Composed: #<n> <sha>[ since <commit>]` out of a tip's message. */
export function parsePrevious(body: string, prefix: '#' | '!', tip: string): Map<number, Previous> {
  const out = new Map<number, Previous>();
  const re = new RegExp(`^Composed: \\${prefix}(\\d+) ([0-9a-f]{40})(?: since ([0-9a-f]{40}))?$`);
  for (const line of body.split('\n')) {
    const m = re.exec(line);
    if (m) out.set(Number(m[1]), { sha: m[2]!, since: m[3] ?? tip });
  }
  return out;
}

/** The `base: <branch>@<sha>` line of a composed commit's message. */
export function parseBaseSha(body: string): string {
  const m = /^base: \S+@([0-9a-f]{40})$/m.exec(body);
  return m?.[1] ?? '';
}

export interface MessageInput {
  prefix: '#' | '!';
  base: string;
  baseSha: string;
  included: Included[];
  skipped: Skipped[];
  held: Held[];
  noun: 'pull requests' | 'merge requests';
  run?: string;
}

export function describeConflicts(conflicts: { path: string; with: string[] }[]): string {
  if (conflicts.length === 0) return 'does not merge cleanly';
  return 'conflicts on ' + conflicts.map((c) => `${c.path} (with ${c.with.join(', ')})`).join(', ');
}

export function commitMessage(m: MessageInput): string {
  const p = m.prefix;
  const lines: string[] = [];
  const headline = `compose: ${m.base}@${short(m.baseSha)}`;
  lines.push(m.included.length > 0 ? `${headline} + ${m.included.map((c) => `${p}${c.number}`).join(' + ')}` : `${headline} (no ${m.noun} labelled)`);
  lines.push('', `base: ${m.base}@${m.baseSha}`);

  const fresh = m.included.filter((c) => !c.since && !c.stale);
  const unchanged = m.included.filter((c) => c.since && !c.stale);
  const stale = m.included.filter((c) => c.stale);
  if (fresh.length) {
    lines.push('included (new or updated):');
    for (const c of fresh) lines.push(`  - ${p}${c.number} ${c.title} (${short(c.sha)})`);
  }
  if (unchanged.length) {
    lines.push('included (unchanged):');
    for (const c of unchanged) lines.push(`  - ${p}${c.number} ${c.title} (${short(c.sha)}) — since ${short(c.since!)}`);
  }
  if (stale.length) {
    lines.push('included (previously composed commit; newest not green yet):');
    for (const c of stale) {
      const detail = c.status ?? (c.checks && c.checks.length ? `${c.head_state}: ${c.checks.join(', ')}` : c.head_state);
      lines.push(`  - ${p}${c.number} ${c.title} (${short(c.sha)}) — newest ${short(c.head!)} has checks ${detail}`);
    }
  }
  if (m.skipped.length) {
    lines.push('skipped (does not merge cleanly):');
    for (const s of m.skipped) lines.push(`  - ${p}${s.number} ${s.title} (${short(s.sha)}) — ${describeConflicts(s.conflicts)}`);
  }
  if (m.held.length) {
    lines.push('held back (checks not passed):');
    for (const h of m.held) {
      const detail = h.status ?? (h.checks && h.checks.length ? `${h.state}: ${h.checks.join(', ')}` : h.state);
      lines.push(`  - ${p}${h.number} ${h.title} (${short(h.sha)}) — checks ${detail}`);
    }
  }
  if (m.run) lines.push('', `recomputed by ${m.run}`);
  if (m.included.length) {
    lines.push('');
    for (const c of m.included) lines.push(`Composed: ${p}${c.number} ${c.sha}${c.since ? ` since ${c.since}` : ''}`);
  }
  return lines.join('\n') + '\n';
}
