// The `land` action's entrypoint: inputs → land → outputs → summary.
import * as core from '@actions/core';
import * as github from '@actions/github';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseChecks, parseList } from '../core/compose.js';
import { land, landSummaryLines } from '../core/land.js';
import { approved, checkState, listCandidates, type GitHubForgeOptions } from './forge.js';

export async function run(): Promise<void> {
  const log = (m: string) => (m.startsWith('warning:') ? core.warning(m.slice('warning:'.length).trim()) : core.info(`land: ${m}`));
  const token = core.getInput('token', { required: true });
  core.setSecret(token);
  const { owner, repo } = github.context.repo;
  const forge: GitHubForgeOptions = { octokit: github.getOctokit(token), owner, repo, ignoredChecks: parseList(core.getInput('ignored-checks')) };
  for (const [k, v] of [
    ['GIT_AUTHOR_NAME', core.getInput('git-user-name')],
    ['GIT_AUTHOR_EMAIL', core.getInput('git-user-email')],
    ['GIT_COMMITTER_NAME', core.getInput('git-user-name')],
    ['GIT_COMMITTER_EMAIL', core.getInput('git-user-email')],
  ]) {
    if (v) process.env[k!] = v;
  }
  const base = core.getInput('base') || 'main';

  const r = await land({
    repo: process.cwd(),
    base,
    branch: core.getInput('branch') || 'compose',
    labels: parseList(core.getInput('labels') || 'compose'),
    includeForks: core.getBooleanInput('include-forks'),
    checks: parseChecks(core.getInput('checks') || 'require-passed'),
    generatedPaths: parseList(core.getInput('generated-paths')),
    mergeDrivers: core.getInput('merge-drivers'),
    dryRun: core.getBooleanInput('dry-run'),
    driversDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'drivers'),
    retryPauseMs: 5000,
    pushRemote: 'origin',
    secrets: [token],
    prefix: '#',
    noun: 'pull requests',
    headRef: (n) => `refs/pull/${n}/head`,
    run: `run ${process.env.GITHUB_RUN_ID ?? '?'} (${process.env.GITHUB_EVENT_NAME ?? 'unknown event'})`,
    forge: { listCandidates: (l) => listCandidates(forge, l), checkState: (c) => checkState(forge, c) },
    landForge: { approved: (n) => approved(forge, n) },
    requireProven: core.getBooleanInput('require-proven'),
    requireApproved: core.getBooleanInput('require-approved'),
    log,
  });

  core.setOutput('landed', String(r.landed));
  core.setOutput('sha', r.commit);
  core.setOutput('included', r.included.map((i) => i.number).join(','));
  core.setOutput('reason', r.reason);
  core.setOutput('result', JSON.stringify(r));
  core.summary.addHeading(`Land onto \`${base}\``, 2);
  core.summary.addCodeBlock(landSummaryLines(r, '#').join('\n'));
  await core.summary.write();
  if (!r.landed && r.reason !== 'dry run' && r.reason !== 'nothing to land') core.setFailed(r.reason);
}

run().catch((e: Error) => core.setFailed(e.message));
