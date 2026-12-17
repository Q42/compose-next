// GitHub-specific: workflows always from base, re-root under the GITHUB_TOKEN
// rule, check state from check runs + statuses, report wording.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { conflictBody, marker, report, type ReportApi } from '../src/core/report.js';
import { stateFromChecks } from '../src/github/forge.js';
import { fixture, numbers, sh, type Fixture } from './helpers.js';

let fx: Fixture;
beforeEach(async () => {
  fx = await fixture();
});
afterEach(() => fx.cleanup());

describe('workflows', () => {
  it('always come from base; conflicts there never skip a pr', async () => {
    await fx.pr(1, { '.github/workflows/ci.yml': 'name: a\n', '.github/workflows/new.yml': 'name: new\n', 'one.txt': 'one\n' });
    await fx.pr(2, { '.github/workflows/ci.yml': 'name: b\n', 'two.txt': 'two\n' });
    const r = await fx.compose();
    expect(numbers(r.included)).toEqual([1, 2]);
    expect(fx.composed('.github/workflows/ci.yml')).toBe('name: ci');
    expect(fx.composed('.github/workflows/new.yml')).toBeNull();
    expect(fx.composed('one.txt')).toBe('one');
  });

  it('re-roots on base when base workflows changed, then appends again', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    await fx.advanceMain({ '.github/workflows/ci.yml': 'name: ci2\n' });
    await fx.compose();
    expect(sh(fx.origin, ['rev-parse', 'compose^'])).toBe(sh(fx.origin, ['rev-parse', 'main']));
    expect(fx.composed('.github/workflows/ci.yml')).toBe('name: ci2');
    const second = fx.tip();
    await fx.pr(2, { 'two.txt': 'two\n' });
    await fx.compose();
    expect(sh(fx.origin, ['rev-parse', 'compose^'])).toBe(second);
  });
});

describe('check state', () => {
  const run = (name: string, conclusion: string | null, status = 'completed') => ({ name, status, conclusion });
  it('maps check runs and statuses', () => {
    expect(stateFromChecks(null, null, []).state).toBe('unknown');
    expect(stateFromChecks([], [], []).state).toBe('unknown');
    expect(stateFromChecks([run('ci', 'success')], [], []).state).toBe('passed');
    expect(stateFromChecks([run('ci', 'neutral'), run('x', 'skipped')], [], []).state).toBe('passed');
    expect(stateFromChecks([run('ci', null, 'in_progress')], [], [])).toEqual({ state: 'pending', checks: ['ci'] });
    expect(stateFromChecks([run('ci', 'cancelled')], [], []).state).toBe('pending');
    expect(stateFromChecks([run('lint', 'failure'), run('build', 'success')], [], [])).toEqual({ state: 'failed', checks: ['lint'] });
    expect(stateFromChecks([run('ci', 'success')], [run('status', 'failure')], []).state).toBe('failed');
    expect(stateFromChecks([run('lint', 'failure'), run('build', 'success')], [], ['lint']).state).toBe('passed');
    expect(stateFromChecks([run('Included on staging', 'failure')], [], ['Included on staging']).state).toBe('unknown');
  });
});

describe('report', () => {
  function fakeApi() {
    const labels = new Map<number, Set<string>>();
    const comments = new Map<number, string[]>();
    const log: string[] = [];
    const api: ReportApi = {
      async hasLabel(n, l) { return labels.get(n)?.has(l) ?? false; },
      async addLabel(n, l) { log.push(`add ${n} ${l}`); (labels.get(n) ?? labels.set(n, new Set()).get(n)!).add(l); },
      async removeLabel(n, l) { log.push(`remove ${n} ${l}`); labels.get(n)?.delete(l); },
      async comments(n) { return [...(comments.get(n) ?? [])].reverse(); },
      async comment(n, body) { log.push(`comment ${n}`); (comments.get(n) ?? comments.set(n, []).get(n)!).push(body); },
    };
    return { api, labels, comments, log };
  }

  it('labels and comments once per head, clears the label when included again', async () => {
    await fx.pr(1, { 'app.txt': 'one\n' });
    await fx.pr(2, { 'app.txt': 'two\n' });
    const r = await fx.compose();
    const f = fakeApi();
    await report(f.api, r, 'compose-conflict', { prefix: '#', noun: 'pull request' }, () => {});
    expect(f.log).toEqual(['add 2 compose-conflict', 'comment 2']);
    const body = f.comments.get(2)![0]!;
    expect(body).toContain('`app.txt` — with #1');
    expect(body).toContain('rebasing onto `main` alone will not clear');
    expect(body).toContain(marker('compose-conflict', r.skipped[0]!.sha));
    f.log.length = 0;
    await report(f.api, r, 'compose-conflict', { prefix: '#', noun: 'pull request' }, () => {});
    expect(f.log).toEqual([]);
    // Included again after a fix: label cleared.
    f.labels.set(1, new Set(['compose-conflict']));
    await report(f.api, r, 'compose-conflict', { prefix: '#', noun: 'pull request' }, () => {});
    expect(f.log).toEqual(['remove 1 compose-conflict']);
  });

  it('advice matches the cause', () => {
    const w = { prefix: '#', noun: 'pull request' } as const;
    expect(conflictBody({ number: 1, sha: 'a'.repeat(40), title: '', url: '', conflicts: [{ path: 'x', with: ['main'] }] }, 'staging', 'main', w)).toContain('Rebase onto `main` and push to retry.');
    expect(conflictBody({ number: 1, sha: 'a'.repeat(40), title: '', url: '', conflicts: [] }, 'staging', 'main', w)).toContain('without reporting a conflicting path');
  });

  it('a failing api call counts and does not stop the others', async () => {
    await fx.pr(1, { 'app.txt': 'one\n' });
    await fx.pr(2, { 'app.txt': 'two\n' });
    await fx.pr(3, { 'app.txt': 'three\n' });
    const r = await fx.compose();
    const f = fakeApi();
    const addLabel = f.api.addLabel;
    f.api.addLabel = async (n, l) => { if (n === 2) throw new Error('boom'); return addLabel(n, l); };
    const failures = await report(f.api, r, 'compose-conflict', { prefix: '#', noun: 'pull request' }, () => {});
    expect(failures).toBe(1);
    expect(f.log).toContain('add 3 compose-conflict');
    expect(f.log).toContain('comment 2');
  });
});
