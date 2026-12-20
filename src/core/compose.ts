// Recompute `branch` as origin/`base` plus every open PR carrying one of the
// labels, merged in ascending number, and push the result when — and only
// when — its tree changed. docs/spec.md is the contract; both flows call this with
// their own forge functions and policy.
//
// The branch is derived and disposable. COMPOSING ALWAYS SUCCEEDS: everything
// that can go wrong per PR affects that PR only; an empty queue composes to a
// mirror of base. The one fatal outcome is being unable to push the branch,
// because deploying a stale one would ship content nobody asked for.
//
// Merges are REAL merges (--no-ff) in a scratch worktree, so a PR stacked on
// another queued PR merges as just the difference between them. Only the
// resulting TREE is published, as one commit with no link to any PR commit.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installDrivers, isAutoResolved, parseRules, resolveConflicts, unmergedPaths } from './drivers.js';
import { deleteBranch, fetchRefs, git, gitOk, pushBranch, rev, treeOf } from './git.js';
import { commitMessage, parsePrevious } from './message.js';
import type { Candidate, CheckState, ChecksMode, ComposeResult, Conflict, EmptyQueue, Held, Included, Logger, Skipped } from './types.js';

export interface Forge {
  /** Open PRs carrying this one label. */
  listCandidates(label: string): Promise<Candidate[]>;
  /** The head's checks, read from results its own checks already produced. */
  checkState(c: Candidate): Promise<CheckState>;
}

export interface ComposeOptions {
  repo: string;
  base: string;
  branch: string;
  labels: string[];
  includeForks: boolean;
  checks: ChecksMode;
  generatedPaths: string[];
  mergeDrivers: string;
  emptyQueue: EmptyQueue;
  dryRun: boolean;
  driversDir: string;
  retryPauseMs: number;
  /** `origin`, or a URL carrying a token (scrubbed from errors via `secrets`). */
  pushRemote: string;
  secrets: string[];
  prefix: '#' | '!';
  noun: 'pull requests' | 'merge requests';
  /** Where the forge exposes a PR's head: refs/pull/<n>/head, refs/merge-requests/<n>/head. */
  headRef: (n: number) => string;
  /** Paths always taken from base in the published tree (GitHub: .github/workflows). */
  restoreFromBase: string[];
  /** Re-root on base when a restored path differs between tip and base (the GITHUB_TOKEN rule). */
  rerootWhenRestoredPathsChange: boolean;
  /** "run 123 (push)" / "pipeline 456 (schedule)", for the commit message. */
  run?: string;
  /**
   * Under `require-passed`, keep a PR at its previously composed commit while
   * a newer head is not green (default). Landing sets false: only heads land.
   */
  allowStale?: boolean;
  forge: Forge;
  log: Logger;
}

const short = (sha: string) => sha.slice(0, 7);

async function pathTree(dir: string, commit: string, p: string): Promise<string> {
  try {
    return await git(dir, ['rev-parse', '--verify', '--quiet', `${commit}:${p}`]);
  } catch {
    return 'none';
  }
}

/**
 * The parent of the next composed commit: the previous tip, so every push is
 * a fast-forward and `git log` is the audit trail — unless a restored path
 * (base's workflows) changed since the last composition and the forge's
 * token may not push that diff; then re-root on base for this run.
 */
export async function chooseParent(dir: string, baseSha: string, tip: string, restored: string[], reroot: boolean): Promise<string> {
  if (!tip) return baseSha;
  if (reroot) {
    for (const p of restored) {
      if ((await pathTree(dir, tip, p)) !== (await pathTree(dir, baseSha, p))) return baseSha;
    }
  }
  return tip;
}

export async function compose(o: ComposeOptions): Promise<ComposeResult> {
  const { repo, base, branch, log, prefix } = o;
  const rules = parseRules(o.mergeDrivers);

  await fetchRefs(repo, base, branch, o.retryPauseMs);
  const baseSha = await rev(repo, `refs/remotes/origin/${base}`);
  if (!baseSha) throw new Error(`origin/${base} not found`);
  const tip = await rev(repo, `refs/remotes/origin/${branch}`);
  const tipTree = tip ? await treeOf(repo, tip) : '';

  // What the previous composition merged, from the tip's trailers: the memory
  // that lets `checks: require-passed` keep a PR at its last green commit.
  const previous = tip ? parsePrevious(await git(repo, ['log', '-1', '--format=%B', tip]), prefix, tip) : new Map();

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'compose-'));
  const wt = path.join(tmp, 'worktree');
  await git(repo, ['worktree', 'add', '--quiet', '--detach', wt, baseSha]);
  try {
    return await composeIn(o, { wt, tmp, baseSha, tip, tipTree, previous, rules });
  } finally {
    await gitOk(repo, ['worktree', 'remove', '--force', wt]);
    await rm(tmp, { recursive: true, force: true });
  }
}

interface Ctx {
  wt: string;
  tmp: string;
  baseSha: string;
  tip: string;
  tipTree: string;
  previous: Map<number, { sha: string; since: string }>;
  rules: ReturnType<typeof parseRules>;
}

async function composeIn(o: ComposeOptions, c: Ctx): Promise<ComposeResult> {
  const { wt, baseSha, tip, previous } = c;
  const { log, prefix } = o;
  const autoPaths = [...o.restoreFromBase, ...o.generatedPaths.map((p) => p.trim().replace(/\/$/, '')).filter(Boolean)];
  const installed = await installDrivers(wt, c.rules, o.driversDir, baseSha, c.tmp);

  // ── the queue: open PRs carrying ANY label, oldest first ──────────────────
  // One listing per label, unioned. Ascending number, so composition order is
  // stable and obvious and a long-lived PR is not displaced by a newcomer. A
  // listing that fails is not worth failing over: the next run retries.
  const found = new Map<number, Candidate>();
  for (const label of o.labels) {
    try {
      for (const cand of await o.forge.listCandidates(label)) found.set(cand.number, cand);
    } catch (e) {
      log(`warning: could not list ${o.noun} labelled '${label}' (${(e as Error).message}); composing without them`);
    }
  }
  let queue = [...found.values()].sort((a, b) => a.number - b.number);
  const forks = queue.filter((q) => q.fork);
  if (!o.includeForks && forks.length) {
    log(`ignoring fork ${o.noun} ${forks.map((q) => prefix + q.number).join(', ')} (include-forks is false)`);
    queue = queue.filter((q) => !q.fork);
  }
  log(`queue: ${queue.length ? queue.map((q) => prefix + q.number).join(', ') : 'empty'}`);

  // ── merge the queue ──────────────────────────────────────────────────────
  const included: Included[] = [];
  const skipped: Skipped[] = [];
  const held: Held[] = [];
  const filesOf = new Map<number, Set<string>>();

  const resetTree = async () => {
    await gitOk(wt, ['merge', '--abort']);
    await git(wt, ['reset', '--quiet', '--hard', 'HEAD']);
    await git(wt, ['clean', '-fdq']);
  };

  // Read while the failed merge is still in the index: per conflicted path,
  // the queue PRs merged ahead that also changed it, or base when none did.
  // The advice differs: a conflict with base clears by rebasing; one with a
  // queued PR does not.
  const conflictDetails = async (): Promise<Conflict[]> => {
    const out: Conflict[] = [];
    for (const p of await unmergedPaths(wt)) {
      if (isAutoResolved(p, autoPaths)) continue;
      const culprits = included.filter((i) => filesOf.get(i.number)?.has(p)).map((i) => `${prefix}${i.number}`);
      out.push({ path: p, with: culprits.length ? culprits : [o.base] });
    }
    return out;
  };

  const mergeHead = async (n: number, head: string): Promise<boolean> => {
    if (await gitOk(wt, ['merge', '--quiet', '--no-ff', '--no-edit', '-m', `Compose ${prefix}${n}`, head])) return true;
    if (await resolveConflicts({ worktree: wt, baseSha, autoPaths, driversDir: o.driversDir, installed, log })) {
      await git(wt, ['commit', '--quiet', '--no-edit']);
      return true;
    }
    return false;
  };

  for (const cand of queue) {
    const n = cand.number;
    let sha = cand.sha;
    let stale: { head: string; state: CheckState } | undefined;

    if (o.checks !== 'ignore') {
      const cs = await o.forge.checkState(cand);
      const hold = o.checks === 'hold-failed' ? cs.state === 'failed' : cs.state !== 'passed';
      if (hold) {
        const prev = previous.get(n);
        if (o.checks === 'require-passed' && prev?.sha === sha) {
          // Composed last time at this very commit; its checks are being
          // re-run. Keeping it is the no-flapping rule applied to itself.
          log(`${prefix}${n}: checks ${cs.state} on ${short(sha)}, but it was composed last time; keeping it`);
        } else if (o.checks === 'require-passed' && prev && o.allowStale !== false) {
          log(`${prefix}${n}: checks ${cs.state} on ${short(sha)}; composing ${short(prev.sha)} (previously composed) instead`);
          stale = { head: sha, state: cs };
          sha = prev.sha;
        } else {
          log(`${prefix}${n}: checks ${cs.state} on ${short(sha)}; holding it back`);
          held.push({ number: n, sha, title: cand.title, url: cand.url, state: cs.state, ...(cs.checks && { checks: cs.checks }), ...(cs.status !== undefined && { status: cs.status }) });
          continue;
        }
      }
    }

    // The forge exposes every PR's head under a read-only ref in the base
    // repository, forks included. Forced: the local ref survives between runs
    // on a reused checkout and the PR may have been rebased since. A
    // previously composed commit is fetched by SHA; after a force-push it may
    // no longer be reachable, which holds the PR rather than skipping it.
    const local = `refs/compose/${n}`;
    const fetched = await gitOk(wt, ['fetch', '--quiet', 'origin', `+${stale ? sha : o.headRef(n)}:${local}`]) || (await gitOk(wt, ['fetch', '--quiet', 'origin', `+${stale ? sha : o.headRef(n)}:${local}`]));
    if (!fetched) {
      if (stale) {
        log(`${prefix}${n}: previously composed ${short(sha)} is no longer fetchable; holding it back`);
        held.push({ number: n, sha: stale.head, title: cand.title, url: cand.url, state: stale.state.state, ...(stale.state.checks && { checks: stale.state.checks }), ...(stale.state.status !== undefined && { status: stale.state.status }) });
      } else {
        log(`${prefix}${n}: cannot fetch ${o.headRef(n)}; skipping`);
        skipped.push({ number: n, sha, title: cand.title, url: cand.url, conflicts: [] });
      }
      continue;
    }
    const head = (await rev(wt, local)) || sha;

    if (await mergeHead(n, head)) {
      let mergeBase = baseSha;
      try {
        mergeBase = await git(wt, ['merge-base', baseSha, head]);
      } catch {
        /* unrelated histories: attribute everything */
      }
      const changed = (await git(wt, ['diff', '--name-only', mergeBase, head])).split('\n').filter(Boolean);
      filesOf.set(n, new Set(changed));
      const prev = previous.get(n);
      const entry: Included = { number: n, sha: head, title: cand.title, url: cand.url };
      if (prev?.sha === head) entry.since = prev.since;
      if (stale) {
        entry.stale = true;
        entry.head = stale.head;
        entry.head_state = stale.state.state;
        if (stale.state.checks) entry.checks = stale.state.checks;
        if (stale.state.status !== undefined) entry.status = stale.state.status;
      }
      included.push(entry);
      log(`${prefix}${n}: merged (${changed.length} files)`);
    } else {
      const conflicts = await conflictDetails();
      await resetTree();
      skipped.push({ number: n, sha: head, title: cand.title, url: cand.url, conflicts });
      log(`${prefix}${n}: does not merge cleanly (${conflicts.length ? conflicts.map((k) => k.path).join(', ') : 'no conflicting path reported'}); skipping`);
    }
  }

  // The published tree carries base's copy of every restored path, whatever
  // the PRs did to them: a labelled PR changes what the branch builds, never
  // what the workflows that build it do.
  for (const p of o.restoreFromBase) {
    await git(wt, ['rm', '-rfq', '--ignore-unmatch', '--', p]);
    if (await gitOk(wt, ['rev-parse', '--verify', '--quiet', `${baseSha}:${p}`])) await git(wt, ['checkout', '--quiet', baseSha, '--', p]);
  }
  const tree = await git(wt, ['write-tree']);

  // ── publish ──────────────────────────────────────────────────────────────
  const result = (changed: boolean, pushed: boolean, deleted: boolean, commit: string): ComposeResult => ({
    branch: o.branch, base: o.base, base_sha: baseSha, tree, commit, changed, pushed, deleted, mirrored: false, included, skipped, held,
  });

  if (included.length === 0 && o.emptyQueue === 'delete') {
    if (!tip) {
      log(`nothing to compose and ${o.branch} does not exist — nothing to do`);
      return result(false, false, false, '');
    }
    if (o.dryRun) {
      log(`nothing to compose — would delete ${o.branch} (dry run)`);
      return result(true, false, false, '');
    }
    await deleteBranch(o.repo, o.pushRemote, o.branch, o.retryPauseMs, o.secrets);
    log(`nothing to compose — deleted ${o.branch}`);
    return result(true, false, true, '');
  }
  if (included.length === 0) log(`nothing merged — ${o.branch} mirrors ${o.base}`);

  if (tree === c.tipTree) {
    log(`composed tree ${short(tree)} is already on ${o.branch} — nothing to do`);
    return result(false, false, false, tip);
  }

  const parent = await chooseParent(wt, baseSha, tip, o.restoreFromBase, o.rerootWhenRestoredPathsChange);
  if (tip && parent !== tip) log(`${o.base}'s restored paths changed since the last composition; re-rooting ${o.branch} on ${o.base}`);
  const message = commitMessage({ prefix, base: o.base, baseSha, included, skipped, held, noun: o.noun, run: o.run });
  const commit = await git(wt, ['commit-tree', tree, '-p', parent, '-m', message]);

  if (o.dryRun) {
    log(`composed tree ${short(tree)} differs from ${o.branch} — not pushing (dry run)`);
    return result(true, false, false, commit);
  }
  // The one genuinely fatal step: without this push, the branch still points
  // at an earlier composition and everything downstream would deploy that.
  await pushBranch(o.repo, o.pushRemote, o.branch, commit, tip, o.retryPauseMs, o.secrets);
  log(`pushed ${short(commit)} to ${o.branch}`);
  return result(true, true, false, commit);
}

export type MirrorOptions = Pick<ComposeOptions, 'repo' | 'base' | 'branch' | 'retryPauseMs' | 'pushRemote' | 'secrets' | 'restoreFromBase' | 'rerootWhenRestoredPathsChange' | 'log'>;

/**
 * Point the branch at base's tree: the fallback for a compose that failed for
 * a reason other than a PR not merging. An environment tracking base is wrong;
 * one silently stuck on a composition whose PRs have since changed is worse,
 * because nothing about it looks broken. Still appended on the current tip.
 */
export async function mirror(o: MirrorOptions): Promise<ComposeResult> {
  await fetchRefs(o.repo, o.base, o.branch, o.retryPauseMs);
  const baseSha = await rev(o.repo, `refs/remotes/origin/${o.base}`);
  if (!baseSha) throw new Error(`origin/${o.base} not found`);
  const tree = await treeOf(o.repo, baseSha);
  const tip = await rev(o.repo, `refs/remotes/origin/${o.branch}`);
  const tipTree = tip ? await treeOf(o.repo, tip) : '';
  const result = (changed: boolean, pushed: boolean, commit: string): ComposeResult => ({
    branch: o.branch, base: o.base, base_sha: baseSha, tree, commit, changed, pushed, deleted: false, mirrored: true, included: [], skipped: [], held: [],
  });
  if (tree === tipTree) {
    o.log(`${o.branch} already mirrors ${o.base}`);
    return result(false, false, tip);
  }
  const parent = await chooseParent(o.repo, baseSha, tip, o.restoreFromBase, o.rerootWhenRestoredPathsChange);
  const commit = await git(o.repo, ['commit-tree', tree, '-p', parent, '-m', `compose: mirror ${o.base}@${short(baseSha)} after a failed compose\n`]);
  await pushBranch(o.repo, o.pushRemote, o.branch, commit, tip, o.retryPauseMs, o.secrets);
  o.log(`pushed ${short(commit)} to ${o.branch} (mirror of ${o.base})`);
  return result(true, true, commit);
}

/** One line per PR for the job log / summary, so "why isn't mine on it?" is answerable from the run. */
export function summaryLines(r: ComposeResult, prefix: '#' | '!'): string[] {
  const lines = [`Composed ${r.branch} from ${r.base}@${short(r.base_sha)}`];
  for (const i of r.included) {
    lines.push(`  included  ${prefix}${i.number} (${short(i.sha)}) ${i.title}`);
    if (i.stale) lines.push(`            at its previously composed commit; newest ${short(i.head!)} has checks ${i.status ?? i.head_state}${i.checks?.length ? `: ${i.checks.join(', ')}` : ''}`);
  }
  for (const s of r.skipped) {
    const why = s.conflicts.length ? 'conflicts on ' + s.conflicts.map((k) => `${k.path} (with ${k.with.join(', ')})`).join(', ') : 'does not merge cleanly';
    lines.push(`  skipped   ${prefix}${s.number} (${short(s.sha)}) ${s.title} — ${why}`);
  }
  for (const h of r.held) lines.push(`  held back ${prefix}${h.number} (${short(h.sha)}) ${h.title} — checks ${h.status ?? h.state}${h.checks?.length ? `: ${h.checks.join(', ')}` : ''}`);
  if (r.mirrored) lines.push(`  composing failed — ${r.branch} mirrors ${r.base}`);
  else if (r.included.length === 0) lines.push(r.deleted ? `  nothing labelled — ${r.branch} deleted` : `  nothing merged — ${r.branch} mirrors ${r.base}`);
  lines.push(r.pushed ? `  pushed ${short(r.commit)}` : r.changed ? '  tree changed — not pushed (dry run or deleted)' : '  tree unchanged — nothing pushed');
  return lines;
}

/** Shared input parsing for both entrypoints. */
export function parseList(text: string): string[] {
  return text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
}

export function parseChecks(value: string): ChecksMode {
  if (value === 'ignore' || value === 'hold-failed' || value === 'require-passed') return value;
  throw new Error(`checks must be one of ignore, hold-failed, require-passed (got '${value}')`);
}

export function parseEmptyQueue(value: string): EmptyQueue {
  if (value === 'mirror' || value === 'delete') return value;
  throw new Error(`empty-queue must be mirror or delete (got '${value}')`);
}
