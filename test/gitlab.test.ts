// GitLab-specific: nothing restored from base, always appends, pipeline
// state, waiting for the reconcile requester, API client paging.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkState, listCandidates, stateFromPipeline, type GitLabForgeOptions } from '../src/gitlab/forge.js';
import { fixture, numbers, sh, type Fixture } from './helpers.js';

let fx: Fixture;
beforeEach(async () => {
  fx = await fixture({ prefix: '!', ci: { '.gitlab-ci.yml': 'stages: [test]\n' } });
});
afterEach(() => fx.cleanup());

describe('composition', () => {
  it('ci config is not restored from base', async () => {
    await fx.pr(1, { '.gitlab-ci.yml': 'stages: [deploy]\n' });
    const r = await fx.compose();
    expect(numbers(r.included)).toEqual([1]);
    expect(fx.composed('.gitlab-ci.yml')).toBe('stages: [deploy]');
  });

  it('always appends, even when base ci config changes', async () => {
    await fx.pr(1, { 'one.txt': 'one\n' });
    await fx.compose();
    const first = fx.tip();
    await fx.advanceMain({ '.gitlab-ci.yml': 'stages: [test, deploy]\n' });
    await fx.compose();
    expect(sh(fx.origin, ['rev-parse', 'compose^'])).toBe(first);
  });

  it('uses ! and merge-request refs and trailers', async () => {
    await fx.pr(1, { 'app.txt': 'one\n' });
    const b = await fx.pr(2, { 'app.txt': 'two\n' });
    const r = await fx.compose();
    expect(r.skipped[0]!.conflicts).toEqual([{ path: 'app.txt', with: ['!1'] }]);
    expect(fx.message()).toMatch(/^compose: main@[0-9a-f]{7} \+ !1\n/);
    expect(fx.message()).toContain(`Composed: !1 ${fx.forge.prs.get(1)!.sha}`);
    expect(fx.message()).not.toContain(b);
  });
});

describe('pipeline state', () => {
  it('maps statuses', () => {
    expect(stateFromPipeline('success')).toEqual({ state: 'passed', status: 'success' });
    expect(stateFromPipeline('failed')).toEqual({ state: 'failed', status: 'failed' });
    expect(stateFromPipeline('running').state).toBe('pending');
    expect(stateFromPipeline('canceled').state).toBe('pending');
    expect(stateFromPipeline('manual').state).toBe('pending');
    expect(stateFromPipeline('').state).toBe('unknown');
    expect(stateFromPipeline(undefined).state).toBe('unknown');
  });

  function fakeFetch(routes: Record<string, (init?: RequestInit) => unknown>, calls: string[]) {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const key = Object.keys(routes).find((k) => u.includes(k));
      calls.push(`${init?.method ?? 'GET'} ${u}`);
      if (!key) return new Response('[]', { status: 200 });
      return new Response(JSON.stringify(routes[key]!(init)), { status: 200 });
    }) as typeof fetch;
  }

  it('waits for the mr that requested the reconcile, not for others', async () => {
    const sha = 'a'.repeat(40);
    let status = 'running';
    const calls: string[] = [];
    const slept: number[] = [];
    const o: GitLabForgeOptions = {
      apiUrl: 'https://gitlab.example.com/api/v4',
      projectId: '42',
      token: 't',
      reconcileReason: '!1',
      pipelineWaitMs: 30000,
      sleep: async (ms) => { slept.push(ms); if (slept.length === 2) status = 'success'; },
      fetch: fakeFetch({ '/merge_requests/1/pipelines': () => [{ sha: '0'.repeat(40), status: 'success' }, { sha, status }], '/merge_requests/2/pipelines': () => [{ sha, status: 'running' }] }, calls),
      log: () => {},
    };
    const cand = { number: 1, sha, title: '', url: '', fork: false };
    expect((await checkState(o, cand)).state).toBe('passed');
    expect(slept).toEqual([5000, 5000]);
    expect((await checkState(o, { ...cand, number: 2 })).state).toBe('pending');
    expect(slept).toHaveLength(2);
  });

  it('gives up after pipeline-wait', async () => {
    const sha = 'a'.repeat(40);
    const slept: number[] = [];
    const o: GitLabForgeOptions = {
      apiUrl: 'https://x/api/v4', projectId: '1', token: 't', reconcileReason: '!1', pipelineWaitMs: 12000,
      sleep: async (ms) => { slept.push(ms); },
      fetch: fakeFetch({ '/pipelines': () => [{ sha, status: 'running' }] }, []),
      log: () => {},
    };
    expect((await checkState(o, { number: 1, sha, title: '', url: '', fork: false })).state).toBe('pending');
    expect(slept).toEqual([5000, 5000, 5000]);
  });

  it('lists one label per query, pages, and marks forks by source project', async () => {
    const calls: string[] = [];
    const pages: Record<string, unknown[]> = {
      'page=1': [{ iid: 2, sha: 'b', title: 'two', web_url: 'u2', source_project_id: 42 }],
      'page=2': [{ iid: 9, sha: 'f', title: 'fork', web_url: 'u9', source_project_id: 99 }],
    };
    const o: GitLabForgeOptions = {
      apiUrl: 'https://x/api/v4', projectId: '42', token: 't', pipelineWaitMs: 0, log: () => {},
      fetch: (async (url: string | URL | Request) => {
        const u = String(url);
        calls.push(u);
        const page = u.includes('page=2') ? 'page=2' : 'page=1';
        return new Response(JSON.stringify(pages[page]), { status: 200, headers: page === 'page=1' ? { 'x-next-page': '2' } : {} });
      }) as typeof fetch,
    };
    const got = await listCandidates(o, 'compute next');
    expect(got.map((c) => [c.number, c.fork])).toEqual([[2, false], [9, true]]);
    expect(calls[0]).toContain('labels=compute%20next');
    expect(calls).toHaveLength(2);
  });
});
