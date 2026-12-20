// Landing (docs/spec.md L*): the octopus commit, the proven gate, approvals,
// dry run, and that a not-green head excludes its PR instead of landing an
// older commit.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { land, type LandOptions } from '../src/core/land.js';
import type { CheckState } from '../src/core/types.js';
import { DRIVERS, fixture, numbers, sh, type Fixture } from './helpers.js';

let fx: Fixture;
let approvedSet: Set<number>;
beforeEach(async () => {
  fx = await fixture();
  approvedSet = new Set();
});
afterEach(() => fx.cleanup());

const PASSED: CheckState = { state: 'passed', checks: [] };
const PENDING: CheckState = { state: 'pending', checks: ['ci'] };

function landIt(overrides: Partial<LandOptions> = {}) {
  return land({
    repo: fx.work,
    base: 'main',
    branch: 'compose',
    labels: ['compose'],
    includeForks: false,
    checks: 'ignore',
    generatedPaths: [],
    mergeDrivers: '',
    dryRun: false,
    driversDir: DRIVERS,
    retryPauseMs: 0,
    pushRemote: 'origin',
    secrets: [],
    prefix: '#',
    noun: 'pull requests',
    headRef: fx.headRef,
    forge: fx.forge,
    landForge: { approved: async (n) => approvedSet.has(n) },
    requireProven: true,
    requireApproved: false,
    log: (m) => fx.log.push(m),
    ...overrides,
  });
}

const mainSha = () => sh(fx.origin, ['rev-parse', 'main']);
const parentsOf = (ref: string) => sh(fx.origin, ['rev-list', '--parents', '-1', ref]).split(' ').slice(1);

describe('landing', () => {
  it('lands one commit with base and every pr head as parents', async () => {
    const a = await fx.pr(1, { 'one.txt': 'one\n' });
    const b = await fx.pr(2, { 'two.txt': 'two\n' });
    await fx.compose();
    const before = mainSha();
    const r = await landIt();
    expect(r.landed).toBe(true);
    expect(numbers(r.included)).toEqual([1, 2]);
    expect(mainSha()).toBe(r.commit);
    expect(parentsOf('main')).toEqual([before, a, b]);
    expect(sh(fx.origin, ['show', 'main:one.txt'])).toBe('one');
    expect(sh(fx.origin, ['show', 'main:two.txt'])).toBe('two');
    // Every PR head is now an ancestor of main: the forge closes them as merged.
    for (const h of [a, b]) expect(() => sh(fx.origin, ['merge-base', '--is-ancestor', h, 'main'])).not.toThrow();
    expect(sh(fx.origin, ['log', '-1', '--format=%B', 'main'])).toContain('Land #1 + #2 onto main');
    expect(sh(fx.origin, ['log', '-1', '--format=%B', 'main'])).toContain(`Landed: #1 ${a}`);
  });

  it('lands pr workflow changes: nothing is restored from base', async () => {
    await fx.pr(1, { '.github/workflows/ci.yml': 'name: changed\n' });
    await fx.compose();
    const r = await landIt();
    expect(r.landed).toBe(true);
    expect(sh(fx.origin, ['show', 'main:.github/workflows/ci.yml'])).toBe('name: changed');
  });

  it('dry run builds the commit but pushes nothing', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    const before = mainSha();
    const r = await landIt({ dryRun: true });
    expect(r.landed).toBe(false);
    expect(r.reason).toBe('dry run');
    expect(r.commit).not.toBe('');
    expect(mainSha()).toBe(before);
  });

  it('nothing to land is not a failure', async () => {
    const r = await landIt();
    expect(r.landed).toBe(false);
    expect(r.reason).toBe('nothing to land');
  });
});

describe('gates', () => {
  it('refuses when base moved since the composition', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    await fx.advanceMain({ 'other.txt': 'x\n' });
    const r = await landIt();
    expect(r.landed).toBe(false);
    expect(r.reason).toMatch(/main moved since compose was composed/);
  });

  it('refuses when a pr head differs from what the branch holds', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    await fx.updatePr(1, { 'one.txt': 'two\n' });
    const r = await landIt();
    expect(r.landed).toBe(false);
    expect(r.reason).toMatch(/#1 is on compose at [0-9a-f]{7}, not [0-9a-f]{7}/);
  });

  it('refuses when a labelled pr would land that the branch does not hold, and vice versa', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    await fx.pr(2, { 'two.txt': 'two\n' });
    let r = await landIt();
    expect(r.reason).toMatch(/#2 is not on compose/);
    await fx.compose();
    fx.unlabel(2);
    r = await landIt();
    expect(r.reason).toMatch(/#2 is on compose but would not land/);
  });

  it('refuses when the composed branch does not exist', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    const r = await landIt();
    expect(r.reason).toMatch(/does not exist/);
  });

  it('require-proven off lands the fresh composition', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    const r = await landIt({ requireProven: false });
    expect(r.landed).toBe(true);
  });

  it('require-approved refuses unapproved prs and names them', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.pr(2, { 'two.txt': 'two\n' });
    await fx.compose();
    approvedSet.add(1);
    let r = await landIt({ requireApproved: true });
    expect(r.landed).toBe(false);
    expect(r.unapproved).toEqual([2]);
    approvedSet.add(2);
    r = await landIt({ requireApproved: true });
    expect(r.landed).toBe(true);
  });

  it('a not-green head excludes its pr rather than landing an older commit', async () => {
    const a = await fx.pr(1, { 'one.txt': 'one\n' });
    fx.forge.states.set(a, PASSED);
    await fx.compose({ checks: 'require-passed' });
    const b = await fx.updatePr(1, { 'one.txt': 'two\n' });
    fx.forge.states.set(b, PENDING);
    // The composed branch still holds a (stale fallback); landing must not.
    await fx.compose({ checks: 'require-passed' });
    const r = await landIt({ checks: 'require-passed' });
    expect(r.landed).toBe(false);
    expect(numbers(r.held)).toEqual([1]);
    expect(r.reason).toBe('nothing to land');
  });

  it('with require-proven off, lands on wherever base is now', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    await fx.advanceMain({ 'other.txt': 'x\n' });
    const r = await landIt({ requireProven: false });
    expect(r.landed).toBe(true);
    expect(parentsOf('main')[0]).toBe(sh(fx.origin, ['rev-parse', 'main^']));
    expect(sh(fx.origin, ['show', 'main:other.txt'])).toBe('x');
  });
});
