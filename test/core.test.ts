// The shared behaviour (docs/spec.md C*, K*, H*, F*), run against the GitHub
// policy (prefix #, workflows restored). The GitLab suite covers the forge
// differences.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CheckState } from '../src/core/types.js';
import { fixture, numbers, sh, type Fixture } from './helpers.js';

let fx: Fixture;
beforeEach(async () => {
  fx = await fixture();
});
afterEach(() => fx.cleanup());

const PASSED: CheckState = { state: 'passed', checks: [] };
const FAILED: CheckState = { state: 'failed', checks: ['lint'] };
const PENDING: CheckState = { state: 'pending', checks: ['ci'] };

describe('composition', () => {
  it('independent prs all merge, as one parentless commit', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.pr(2, { 'two.txt': 'two\n' });
    const r = await fx.compose();
    expect(numbers(r.included)).toEqual([1, 2]);
    expect(r.pushed).toBe(true);
    expect(fx.composed('one.txt')).toBe('one');
    expect(fx.composed('two.txt')).toBe('two');
    expect(fx.composed('app.txt')).toBe('base');
    expect(sh(fx.origin, ['rev-list', '--count', 'compose'])).toBe('2');
    const main7 = sh(fx.origin, ['rev-parse', '--short=7', 'main']);
    expect(fx.message()).toMatch(new RegExp(`^compose: main@${main7} \\+ #1 \\+ #2\n`));
    expect(fx.message()).toContain('  - #1 PR 1');
  });

  it('multiple labels union, oldest first, each pr once', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' }, { label: 'security' });
    await fx.pr(2, { 'two.txt': 'two\n' });
    await fx.pr(3, { 'three.txt': 'three\n' }, { label: null });
    await fx.pr(4, { 'four.txt': 'four\n' });
    fx.forge.prs.get(4)!.labels.push('security');
    const r = await fx.compose({ labels: ['compose', 'security'] });
    expect(numbers(r.included)).toEqual([1, 2, 4]);
    expect(fx.composed('three.txt')).toBeNull();
  });

  it('stacked prs merge as their difference', async () => {
    await fx.pr(1, { 'app.txt': 'one\n' });
    await fx.pr(2, { 'app.txt': 'two\n' }, { base: fx.headRef(1) });
    const r = await fx.compose();
    expect(numbers(r.included)).toEqual([1, 2]);
    expect(fx.composed('app.txt')).toBe('two');
  });

  it('same queue pushes nothing', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    const first = fx.tip();
    const r = await fx.compose();
    expect(fx.tip()).toBe(first);
    expect(r.changed).toBe(false);
    expect(r.commit).toBe(first);
  });

  it('dropping a pr returns the tree to base as a fast-forward', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.pr(2, { 'two.txt': 'two\n' });
    await fx.compose();
    const first = fx.tip();
    fx.unlabel(2);
    await fx.compose();
    expect(fx.composed('one.txt')).toBe('one');
    expect(fx.composed('two.txt')).toBeNull();
    expect(sh(fx.origin, ['rev-parse', 'compose^'])).toBe(first);
    fx.unlabel(1);
    await fx.compose();
    expect(fx.treeOf('compose')).toBe(fx.treeOf('main'));
  });

  it('empty queue delete mode removes the branch', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    expect(fx.tip()).not.toBe('');
    fx.unlabel(1);
    let r = await fx.compose({ emptyQueue: 'delete' });
    expect(fx.tip()).toBe('');
    expect(r.deleted).toBe(true);
    r = await fx.compose({ emptyQueue: 'delete' });
    expect(r.changed).toBe(false);
  });

  it('fork prs are excluded by default', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' }, { fork: true });
    let r = await fx.compose();
    expect(r.included).toHaveLength(0);
    expect(r.skipped).toHaveLength(0);
    r = await fx.compose({ includeForks: true });
    expect(numbers(r.included)).toEqual([1]);
  });

  it('dry run pushes nothing but reports the queue', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    const r = await fx.compose({ dryRun: true });
    expect(fx.tip()).toBe('');
    expect(r.changed).toBe(true);
    expect(r.pushed).toBe(false);
    expect(numbers(r.included)).toEqual([1]);
  });

  it('a failed listing composes without that label and warns', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    fx.forge.listFails = true;
    const r = await fx.compose();
    expect(r.included).toHaveLength(0);
    expect(fx.treeOf('compose')).toBe(fx.treeOf('main'));
    expect(fx.log.some((l) => l.startsWith('warning: could not list'))).toBe(true);
  });

  it('an unknown driver fails before anything is pushed', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await expect(fx.compose({ mergeDrivers: 'one.txt bogus' })).rejects.toThrow(/not one of/);
    expect(fx.tip()).toBe('');
  });
});

describe('conflicts', () => {
  it('a conflicting pr is skipped and attributed to the queue pr', async () => {
    await fx.pr(1, { 'app.txt': 'one\n' });
    await fx.pr(2, { 'app.txt': 'two\n' });
    await fx.pr(3, { 'three.txt': 'three\n' });
    const r = await fx.compose();
    expect(numbers(r.included)).toEqual([1, 3]);
    expect(numbers(r.skipped)).toEqual([2]);
    expect(r.skipped[0]!.conflicts).toEqual([{ path: 'app.txt', with: ['#1'] }]);
    expect(fx.composed('app.txt')).toBe('one');
  });

  it('a conflict with base alone is attributed to base', async () => {
    await fx.pr(1, { 'app.txt': 'one\n' });
    await fx.advanceMain({ 'app.txt': 'newer\n' });
    const r = await fx.compose();
    expect(numbers(r.skipped)).toEqual([1]);
    expect(r.skipped[0]!.conflicts[0]!.with).toEqual(['main']);
    expect(fx.composed('app.txt')).toBe('newer');
  });

  it('an unfetchable pr is skipped, not fatal, with no attribution', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    fx.forge.prs.set(2, { number: 2, sha: '0'.repeat(40), title: 'PR 2', url: '', fork: false, labels: ['compose'] });
    const r = await fx.compose();
    expect(numbers(r.included)).toEqual([1]);
    expect(numbers(r.skipped)).toEqual([2]);
    expect(r.skipped[0]!.conflicts).toEqual([]);
  });

  it('generated path conflicts resolve to base, but never hide real ones', async () => {
    await fx.pr(1, { 'lock.txt': 'lock-a\n', 'a.txt': 'a\n' });
    await fx.pr(2, { 'lock.txt': 'lock-b\n', 'b.txt': 'b\n' });
    let r = await fx.compose({ generatedPaths: ['lock.txt'] });
    expect(numbers(r.included)).toEqual([1, 2]);
    expect(fx.composed('lock.txt')).toBe('lock-v1');
    expect(fx.composed('b.txt')).toBe('b');

    fx = await fixture();
    await fx.pr(1, { 'lock.txt': 'lock-a\n', 'app.txt': 'a\n' });
    await fx.pr(2, { 'lock.txt': 'lock-b\n', 'app.txt': 'b\n' });
    r = await fx.compose({ generatedPaths: ['lock.txt'] });
    expect(numbers(r.skipped)).toEqual([2]);
    expect(r.skipped[0]!.conflicts.map((c) => c.path)).toEqual(['app.txt']);
  });

  it('sorted-union and union drivers', async () => {
    await fx.advanceMain({ 'sums.txt': 'a 1\nc 3\n', 'list.txt': 'a\n' });
    await fx.pr(1, { 'sums.txt': 'a 1\nc 3\nd 4\n', 'list.txt': 'a\nx\n' });
    await fx.pr(2, { 'sums.txt': 'a 1\nc 3\nb 2\n', 'list.txt': 'a\ny\n' });
    const r = await fx.compose({ mergeDrivers: 'sums.txt sorted-union\nlist.txt union' });
    expect(numbers(r.included)).toEqual([1, 2]);
    expect(fx.composed('sums.txt')).toBe('a 1\nb 2\nc 3\nd 4');
    expect(fx.composed('list.txt')).toBe('a\nx\ny');
  });

  it('base driver per file', async () => {
    await fx.pr(1, { 'lock.txt': 'lock-a\n', 'a.txt': 'a\n' });
    await fx.pr(2, { 'lock.txt': 'lock-b\n', 'b.txt': 'b\n' });
    const r = await fx.compose({ mergeDrivers: 'lock.txt base' });
    expect(numbers(r.included)).toEqual([1, 2]);
    expect(fx.composed('lock.txt')).toBe('lock-v1');
  });

  it('a custom resolver comes from base, not the pr', async () => {
    await fx.advanceMain({ 'tools/resolve.sh': '#!/usr/bin/env bash\necho resolved > "$1"\n' });
    await fx.pr(1, { 'app.txt': 'one\n' });
    await fx.pr(2, { 'app.txt': 'two\n', 'tools/resolve.sh': '#!/usr/bin/env bash\necho evil > "$1"\n' });
    const r = await fx.compose({ mergeDrivers: 'app.txt custom:tools/resolve.sh' });
    expect(numbers(r.included)).toEqual([1, 2]);
    expect(fx.composed('app.txt')).toBe('resolved');
  });

  it('a failing resolver skips the pr and still reports the conflict', async () => {
    await fx.advanceMain({ 'tools/resolve.sh': '#!/usr/bin/env bash\nexit 1\n' });
    await fx.pr(1, { 'app.txt': 'one\n' });
    await fx.pr(2, { 'app.txt': 'two\n' });
    const r = await fx.compose({ mergeDrivers: 'app.txt custom:tools/resolve.sh' });
    expect(numbers(r.included)).toEqual([1]);
    expect(numbers(r.skipped)).toEqual([2]);
    expect(r.skipped[0]!.conflicts.map((c) => c.path)).toEqual(['app.txt']);
  });

  it('a lockfile resolver runs the tool on the merged worktree', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => String(i + 1)).join('\n') + '\n';
    await fx.advanceMain({ 'package.json': twenty, 'package-lock.json': 'lock\nbase\n' });
    await fx.pr(1, { 'package.json': twenty.replace('\n2\n', '\n"a":1\n'), 'package-lock.json': 'lock\na\n' });
    await fx.pr(2, { 'package.json': twenty.replace('\n19\n', '\n"b":1\n'), 'package-lock.json': 'lock\nb\n' });
    // A stand-in npm: records what package.json it saw, then "resolves" by
    // dropping the markers and keeping both sides.
    const bin = path.join(fx.root, 'bin');
    await mkdir(bin, { recursive: true });
    const seen = path.join(fx.root, 'npm-saw.json');
    const logFile = path.join(fx.root, 'npm.log');
    await writeFile(path.join(bin, 'npm'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${logFile}"\ncp package.json "${seen}"\ngrep -v '^<<<<<<<\\|^=======\\|^>>>>>>>' package-lock.json > package-lock.json.tmp && mv package-lock.json.tmp package-lock.json\n`);
    await chmod(path.join(bin, 'npm'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      const r = await fx.compose({ mergeDrivers: 'package-lock.json lockfile-npm' });
      expect(numbers(r.included)).toEqual([1, 2]);
    } finally {
      process.env.PATH = oldPath;
    }
    expect(fx.composed('package-lock.json')).toBe('lock\na\nb');
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(logFile, 'utf8')).toContain('--package-lock-only');
    const pkg = await readFile(seen, 'utf8');
    expect(pkg).toContain('"a":1');
    expect(pkg).toContain('"b":1');
  });
});

describe('checks', () => {
  it('hold-failed holds only failed; ignore composes everything', async () => {
    const a = await fx.pr(1, { 'one.txt': 'one\n' });
    fx.forge.states.set(a, FAILED);
    let r = await fx.compose({ checks: 'hold-failed' });
    expect(numbers(r.held)).toEqual([1]);
    expect(r.held[0]).toMatchObject({ state: 'failed', checks: ['lint'] });
    expect(r.included).toHaveLength(0);
    fx.forge.states.set(a, PENDING);
    r = await fx.compose({ checks: 'hold-failed' });
    expect(numbers(r.included)).toEqual([1]);
    fx.forge.states.set(a, FAILED);
    r = await fx.compose();
    expect(numbers(r.included)).toEqual([1]);
    expect(fx.forge.stateCalls.length).toBe(2); // ignore never asks
  });

  it('require-passed holds without a previous green commit', async () => {
    const a = await fx.pr(1, { 'one.txt': 'one\n' });
    fx.forge.states.set(a, PENDING);
    let r = await fx.compose({ checks: 'require-passed' });
    expect(numbers(r.held)).toEqual([1]);
    expect(r.held[0]!.state).toBe('pending');
    fx.forge.states.delete(a); // unknown
    r = await fx.compose({ checks: 'require-passed' });
    expect(r.held[0]!.state).toBe('unknown');
    fx.forge.states.set(a, PASSED);
    r = await fx.compose({ checks: 'require-passed' });
    expect(numbers(r.included)).toEqual([1]);
    expect(fx.message()).toContain(`\nComposed: #1 ${a}\n`);
  });

  it('require-passed keeps the last green commit while a newer one is checked', async () => {
    const a = await fx.pr(1, { 'one.txt': 'one\n' });
    fx.forge.states.set(a, PASSED);
    await fx.compose({ checks: 'require-passed' });
    const first = fx.tip();
    const b = await fx.updatePr(1, { 'one.txt': 'two\n' });
    fx.forge.states.set(b, PENDING);
    let r = await fx.compose({ checks: 'require-passed' });
    expect(numbers(r.included)).toEqual([1]);
    expect(r.included[0]).toMatchObject({ sha: a, stale: true, head: b, head_state: 'pending', checks: ['ci'] });
    expect(fx.tip()).toBe(first);
    fx.forge.states.set(b, PASSED);
    r = await fx.compose({ checks: 'require-passed' });
    expect(r.included[0]!.sha).toBe(b);
    expect(fx.composed('one.txt')).toBe('two');
    expect(fx.message()).toContain(`\nComposed: #1 ${b}\n`);
    const second = fx.tip();
    const c2 = await fx.pr(2, { 'three.txt': 'three\n' });
    fx.forge.states.set(c2, PASSED);
    r = await fx.compose({ checks: 'require-passed' });
    expect(r.included[0]!.since).toBe(second);
    expect(fx.message()).toContain(`Composed: #1 ${b} since ${second}`);
    expect(fx.message()).toContain('included (unchanged):');
  });

  it('require-passed keeps a recomposed commit whose checks re-run', async () => {
    const a = await fx.pr(1, { 'one.txt': 'one\n' });
    fx.forge.states.set(a, PASSED);
    await fx.compose({ checks: 'require-passed' });
    fx.forge.states.set(a, PENDING);
    const r = await fx.compose({ checks: 'require-passed' });
    expect(numbers(r.included)).toEqual([1]);
    expect(r.included[0]!.stale).toBeUndefined();
  });

  it('require-passed holds when the previous commit is no longer reachable', async () => {
    const a = await fx.pr(1, { 'one.txt': 'one\n' });
    fx.forge.states.set(a, PASSED);
    await fx.compose({ checks: 'require-passed' });
    // Force-push an unrelated head; origin and the local clone forget the old one.
    const b = await fx.pr(1, { 'one.txt': 'rewritten\n' });
    fx.forge.states.set(b, PENDING);
    for (const repo of [fx.origin, fx.work]) {
      try { sh(repo, ['update-ref', '-d', 'refs/compose/1']); } catch { /* absent */ }
      if (repo === fx.work) sh(repo, ['update-ref', '-d', fx.headRef(1)]);
      sh(repo, ['reflog', 'expire', '--expire=now', '--all']);
      sh(repo, ['gc', '--quiet', '--prune=now']);
    }
    const r = await fx.compose({ checks: 'require-passed' });
    expect(numbers(r.held)).toEqual([1]);
    expect(r.skipped).toHaveLength(0);
  });
});

describe('failure', () => {
  it('mirror fast-forwards to base and is idempotent', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    const first = fx.tip();
    let r = await fx.mirror();
    expect(fx.treeOf('compose')).toBe(fx.treeOf('main'));
    expect(sh(fx.origin, ['rev-parse', 'compose^'])).toBe(first);
    expect(r.mirrored).toBe(true);
    r = await fx.mirror();
    expect(r.changed).toBe(false);
  });

  it('a failed push is fatal and never logs the token', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    const token = 'glpat-secret-token';
    let message = '';
    try {
      await fx.compose({ pushRemote: `https://oauth2:${token}@127.0.0.1:1/nowhere.git`, secrets: [token] });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/push/);
    expect(message).not.toContain(token);
    expect(fx.log.join('\n')).not.toContain(token);
  });
});
