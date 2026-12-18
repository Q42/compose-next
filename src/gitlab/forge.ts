// GitLab: listing, pipeline state, labels and notes through the REST API.
// The token goes in a header, never a URL.
import type { ReportApi } from '../core/report.js';
import type { Candidate, CheckState } from '../core/types.js';

export interface GitLabForgeOptions {
  apiUrl: string;
  projectId: string;
  token: string;
  /** The MR that requested this reconcile ("!12"), whose pipeline is still running when the request arrives. */
  reconcileReason?: string;
  /** How long to wait for that MR's pipeline, in ms. */
  pipelineWaitMs: number;
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
  log: (m: string) => void;
}

async function api<T>(o: GitLabForgeOptions, method: string, path: string, body?: unknown): Promise<{ data: T; next: string }> {
  const f = o.fetch ?? fetch;
  const res = await f(`${o.apiUrl}/projects/${encodeURIComponent(o.projectId)}/${path}`, {
    method,
    headers: { 'PRIVATE-TOKEN': o.token, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}`);
  const text = await res.text();
  return { data: (text ? JSON.parse(text) : null) as T, next: res.headers.get('x-next-page') ?? '' };
}

/** Every page of a collection; X-Next-Page is empty on the last one. */
async function all<T>(o: GitLabForgeOptions, path: string, query: string): Promise<T[]> {
  const items: T[] = [];
  let page = '1';
  while (page) {
    const sep = path.includes('?') ? '&' : '?';
    const r = await api<T[]>(o, 'GET', `${path}${sep}${query}${query ? '&' : ''}per_page=100&page=${page}`);
    items.push(...(r.data ?? []));
    page = r.next;
  }
  return items;
}

interface MR {
  iid: number;
  sha: string;
  title: string;
  web_url: string;
  source_project_id?: number;
  labels?: string[];
}

/** One query per label: GitLab reads `labels=a,b` as AND. */
export async function listCandidates(o: GitLabForgeOptions, label: string): Promise<Candidate[]> {
  const mrs = await all<MR>(o, 'merge_requests', `state=opened&scope=all&labels=${encodeURIComponent(label)}`);
  return mrs.map((m) => ({ number: m.iid, sha: m.sha, title: m.title, url: m.web_url, fork: String(m.source_project_id ?? o.projectId) !== String(o.projectId) }));
}

/**
 *   passed   pipeline status `success`
 *   failed   `failed`
 *   pending  anything else that exists (running, manual, canceled, …)
 *   unknown  no pipeline for the head SHA, or the API could not be read
 */
export function stateFromPipeline(status: string | undefined): CheckState {
  if (status === undefined) return { state: 'unknown', status: '' };
  if (status === 'success') return { state: 'passed', status };
  if (status === 'failed') return { state: 'failed', status };
  if (status === '') return { state: 'unknown', status };
  return { state: 'pending', status };
}

async function headPipelineStatus(o: GitLabForgeOptions, c: Candidate): Promise<string | undefined> {
  try {
    // Matched on SHA: right after a push the newest pipeline can belong to the previous commit.
    const pipelines = await all<{ sha: string; status: string }>(o, `merge_requests/${c.number}/pipelines`, '');
    return pipelines.find((p) => p.sha === c.sha)?.status ?? '';
  } catch {
    return undefined;
  }
}

/**
 * A reconcile requested from an MR pipeline arrives while that pipeline is
 * still `running`: the request job is part of it. So the MR that asked is
 * waited for, briefly, rather than composed at its previous commit and left
 * for the schedule.
 */
export async function checkState(o: GitLabForgeOptions, c: Candidate): Promise<CheckState> {
  let cs = stateFromPipeline(await headPipelineStatus(o, c));
  if (cs.state === 'pending' && o.reconcileReason === `!${c.number}`) {
    const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let waited = 0;
    while (cs.state === 'pending' && waited < o.pipelineWaitMs) {
      await sleep(5000);
      waited += 5000;
      cs = stateFromPipeline(await headPipelineStatus(o, c));
    }
    o.log(`!${c.number}: requested this reconcile; waited ${Math.round(waited / 1000)}s for its pipeline (${cs.status || 'none'})`);
  }
  return cs;
}

/** Approved per the project's approval rules. */
export async function approved(o: GitLabForgeOptions, n: number): Promise<boolean> {
  const { data } = await api<{ approved?: boolean }>(o, 'GET', `merge_requests/${n}/approvals`);
  return data.approved === true;
}

export function reportApi(o: GitLabForgeOptions): ReportApi {
  return {
    async hasLabel(n, label) {
      const { data } = await api<MR>(o, 'GET', `merge_requests/${n}`);
      return (data.labels ?? []).includes(label);
    },
    async addLabel(n, label) {
      await api(o, 'PUT', `merge_requests/${n}`, { add_labels: label });
    },
    async removeLabel(n, label) {
      await api(o, 'PUT', `merge_requests/${n}`, { remove_labels: label });
    },
    async comments(n) {
      // One page, newest first: a comment this run might duplicate was written
      // by a recent run, and MRs do not gain 100 notes between runs.
      const { data } = await api<{ body: string }[]>(o, 'GET', `merge_requests/${n}/notes?per_page=100&sort=desc`);
      return data.map((x) => x.body);
    },
    async comment(n, body) {
      await api(o, 'POST', `merge_requests/${n}/notes`, { body });
    },
  };
}
