// Fixture: a bare origin, a work clone, PR heads published the way the forge
// does (refs/pull/<n>/head or refs/merge-requests/<n>/head), and an
// in-memory forge the core composes against. No network.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compose, mirror, type ComposeOptions, type Forge } from '../src/core/compose.js';
import type { Candidate, CheckState, ComposeResult } from '../src/core/types.js';

export const DRIVERS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'drivers');

const identity = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
Object.assign(process.env, identity);

export function sh(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\n$/, '');
}

export class FakeForge implements Forge {
  prs = new Map<number, Candidate & { labels: string[] }>();
  states = new Map<string, CheckState>();
  stateCalls: string[] = [];
  listFails = false;
  async listCandidates(label: string): Promise<Candidate[]> {
    if (this.listFails) throw new Error('listing failed');
    return [...this.prs.values()].filter((p) => p.labels.includes(label)).map(({ labels: _l, ...c }) => c);
  }
  async checkState(c: Candidate): Promise<CheckState> {
    this.stateCalls.push(c.sha);
    return this.states.get(c.sha) ?? { state: 'unknown', checks: [] };
  }
}

export interface Fixture {
  root: string;
  origin: string;
  work: string;
  forge: FakeForge;
  log: string[];
  prefix: '#' | '!';
  headRef: (n: number) => string;
  /** Commit files on main and push. */
  advanceMain(files: Record<string, string | null>): Promise<string>;
  /** A PR head built on `base` (default origin/main), published and listed. */
  pr(n: number, files: Record<string, string | null>, opts?: { label?: string | null; base?: string; fork?: boolean }): Promise<string>;
  /** A new head on top of the PR's current one. */
  updatePr(n: number, files: Record<string, string | null>): Promise<string>;
  unlabel(n: number): void;
  compose(overrides?: Partial<ComposeOptions>): Promise<ComposeResult>;
  mirror(): Promise<ComposeResult>;
  tip(): string;
  treeOf(ref: string): string;
  composed(file: string): string | null;
  message(): string;
  cleanup(): Promise<void>;
}

async function writeFiles(dir: string, files: Record<string, string | null>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    if (content === null) {
      await rm(p, { force: true });
    } else {
      await mkdir(path.dirname(p), { recursive: true });
      await writeFile(p, content);
    }
  }
}

export async function fixture(opts: { prefix?: '#' | '!'; ci?: Record<string, string> } = {}): Promise<Fixture> {
  const prefix = opts.prefix ?? '#';
  const headRef = prefix === '#' ? (n: number) => `refs/pull/${n}/head` : (n: number) => `refs/merge-requests/${n}/head`;
  const root = await mkdtemp(path.join(os.tmpdir(), 'compose-test-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  sh(root, ['init', '--quiet', '--bare', '-b', 'main', origin]);
  sh(root, ['init', '--quiet', '-b', 'main', work]);
  sh(work, ['remote', 'add', 'origin', origin]);
  await writeFiles(work, { 'app.txt': 'base\n', 'lock.txt': 'lock-v1\n', ...(opts.ci ?? { '.github/workflows/ci.yml': 'name: ci\n' }) });
  sh(work, ['add', '-A']);
  sh(work, ['commit', '--quiet', '-m', 'init']);
  sh(work, ['push', '--quiet', 'origin', 'main']);
  const forge = new FakeForge();
  const log: string[] = [];

  const scratch = async (at: string, files: Record<string, string | null>, message: string): Promise<string> => {
    const dir = path.join(root, `scratch-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    sh(work, ['worktree', 'add', '--quiet', '--detach', dir, at]);
    await writeFiles(dir, files);
    sh(dir, ['add', '-A']);
    sh(dir, ['commit', '--quiet', '--allow-empty', '-m', message]);
    const sha = sh(dir, ['rev-parse', 'HEAD']);
    return sha;
  };
  const publish = (sha: string, ref: string) => {
    sh(work, ['push', '--quiet', '--force', 'origin', `${sha}:${ref}`]);
    // Drop the scratch worktrees so nothing local keeps a superseded head alive.
    for (const line of sh(work, ['worktree', 'list', '--porcelain']).split('\n')) {
      if (line.startsWith('worktree ') && line.includes('/scratch-')) sh(work, ['worktree', 'remove', '--force', line.slice('worktree '.length)]);
    }
  };

  const fx: Fixture = {
    root, origin, work, forge, log, prefix, headRef,
    async advanceMain(files) {
      sh(work, ['fetch', '--quiet', 'origin', 'main']);
      const sha = await scratch('origin/main', files, 'main moves');
      publish(sha, 'refs/heads/main');
      return sha;
    },
    async pr(n, files, o = {}) {
      sh(work, ['fetch', '--quiet', 'origin', 'main', `+${headRef(0).replace('0', '*')}:${headRef(0).replace('0', '*')}`]);
      const sha = await scratch(o.base ?? 'origin/main', files, `PR ${n}`);
      publish(sha, headRef(n));
      forge.prs.set(n, { number: n, sha, title: `PR ${n}`, url: `https://example.com/pr/${n}`, fork: o.fork ?? false, labels: o.label === null ? [] : [o.label ?? 'compose'] });
      return sha;
    },
    async updatePr(n, files) {
      sh(work, ['fetch', '--quiet', 'origin', `+${headRef(n)}:${headRef(n)}`]);
      const sha = await scratch(headRef(n), files, `PR ${n} update`);
      publish(sha, headRef(n));
      forge.prs.get(n)!.sha = sha;
      return sha;
    },
    unlabel(n) {
      forge.prs.get(n)!.labels = [];
    },
    compose(overrides = {}) {
      return compose({
        repo: work,
        base: 'main',
        branch: 'compose',
        labels: ['compose'],
        includeForks: false,
        checks: 'ignore',
        generatedPaths: [],
        mergeDrivers: '',
        emptyQueue: 'mirror',
        dryRun: false,
        driversDir: DRIVERS,
        retryPauseMs: 0,
        pushRemote: 'origin',
        secrets: [],
        prefix,
        noun: prefix === '#' ? 'pull requests' : 'merge requests',
        headRef,
        restoreFromBase: prefix === '#' ? ['.github/workflows'] : [],
        rerootWhenRestoredPathsChange: prefix === '#',
        forge,
        log: (m) => log.push(m),
        ...overrides,
      });
    },
    mirror() {
      return mirror({ repo: work, base: 'main', branch: 'compose', retryPauseMs: 0, pushRemote: 'origin', secrets: [], restoreFromBase: prefix === '#' ? ['.github/workflows'] : [], rerootWhenRestoredPathsChange: prefix === '#', log: (m) => log.push(m) });
    },
    tip() {
      try {
        return sh(origin, ['rev-parse', '--verify', '--quiet', 'refs/heads/compose']);
      } catch {
        return '';
      }
    },
    treeOf(ref) {
      return sh(origin, ['rev-parse', `${ref}^{tree}`]);
    },
    composed(file) {
      try {
        return sh(origin, ['show', `compose:${file}`]);
      } catch {
        return null;
      }
    },
    message() {
      return sh(origin, ['log', '-1', '--format=%B', 'compose']);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
  return fx;
}

export const numbers = (xs: { number: number }[]) => xs.map((x) => x.number);
