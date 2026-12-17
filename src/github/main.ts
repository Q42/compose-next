// The GitHub Action entrypoint: inputs → compose (mirror of base if composing
// itself crashed) → outputs → step summary → report → this-pr-status.
import * as core from '@actions/core';
import * as github from '@actions/github';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compose, mirror, parseChecks, parseEmptyQueue, parseList, summaryLines } from '../core/compose.js';
import { conflictLabelFor, report } from '../core/report.js';
import type { ComposeResult } from '../core/types.js';
import { checkState, listCandidates, reportApi, type GitHubForgeOptions } from './forge.js';

const short = (sha: string) => sha.slice(0, 7);

export async function run(): Promise<void> {
  const log = (m: string) => (m.startsWith('warning:') ? core.warning(m.slice('warning:'.length).trim()) : core.info(`compose: ${m}`));
  const token = core.getInput('token', { required: true });
  core.setSecret(token);
  const { owner, repo } = github.context.repo;
  const labels = parseList(core.getInput('labels') || 'compose');
  const branch = core.getInput('branch') || 'compose';
  const base = core.getInput('base') || 'main';
  const dryRun = core.getBooleanInput('dry-run');
  const forge: GitHubForgeOptions = { octokit: github.getOctokit(token), owner, repo, ignoredChecks: parseList(core.getInput('ignored-checks')) };

  for (const [k, v] of [
    ['GIT_AUTHOR_NAME', core.getInput('git-user-name')],
    ['GIT_AUTHOR_EMAIL', core.getInput('git-user-email')],
    ['GIT_COMMITTER_NAME', core.getInput('git-user-name')],
    ['GIT_COMMITTER_EMAIL', core.getInput('git-user-email')],
  ]) {
    if (v) process.env[k!] = v;
  }

  // dist/github/index.js → ../../drivers
  const driversDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'drivers');
  const common = {
    repo: process.cwd(),
    base,
    branch,
    retryPauseMs: 5000,
    pushRemote: 'origin',
    secrets: [token],
    restoreFromBase: ['.github/workflows'],
    rerootWhenRestoredPathsChange: true,
    log,
  };

  let result: ComposeResult;
  try {
    result = await compose({
      ...common,
      labels,
      includeForks: core.getBooleanInput('include-forks'),
      checks: parseChecks(core.getInput('checks') || 'ignore'),
      generatedPaths: parseList(core.getInput('generated-paths')),
      mergeDrivers: core.getInput('merge-drivers'),
      emptyQueue: parseEmptyQueue(core.getInput('empty-queue') || 'mirror'),
      dryRun,
      driversDir,
      prefix: '#',
      noun: 'pull requests',
      headRef: (n) => `refs/pull/${n}/head`,
      run: `run ${process.env.GITHUB_RUN_ID ?? '?'} (${process.env.GITHUB_EVENT_NAME ?? 'unknown event'})`,
      forge: { listCandidates: (l) => listCandidates(forge, l), checkState: (c) => checkState(forge, c) },
    });
  } catch (e) {
    if (dryRun) throw e;
    // Composing never fails over a PR; this covers a compose that broke for
    // a reason unrelated to mergeability. The branch still has to be worth
    // deploying, so mirror base and carry on.
    core.warning(`Could not compose ${branch} (${(e as Error).message}); mirroring ${base} so it still deploys.`);
    result = await mirror(common);
  }

  core.setOutput('changed', String(result.changed));
  core.setOutput('pushed', String(result.pushed));
  core.setOutput('deleted', String(result.deleted));
  core.setOutput('mirrored', String(result.mirrored));
  core.setOutput('sha', result.commit);
  core.setOutput('tree', result.tree);
  core.setOutput('included', result.included.map((i) => i.number).join(','));
  core.setOutput('skipped', result.skipped.map((i) => i.number).join(','));
  core.setOutput('held', result.held.map((i) => i.number).join(','));
  core.setOutput('result', JSON.stringify(result));

  core.summary.addHeading(`Composed \`${branch}\` from \`${base}\`@${short(result.base_sha)}`, 2);
  core.summary.addCodeBlock(summaryLines(result, '#').join('\n'));
  await core.summary.write();

  // Drives an "Included on <branch>" check: pull_request_target attaches this
  // workflow's jobs to the PR that triggered it, and a green compose next to
  // a quiet skip must not pass for "this PR is on the branch".
  const pr = github.context.payload.pull_request?.number;
  if (pr) {
    const status = result.mirrored ? 'compose-failed'
      : result.included.some((i) => i.number === pr) ? 'included'
      : result.skipped.some((i) => i.number === pr) ? 'skipped'
      : result.held.some((i) => i.number === pr) ? 'held'
      : 'missing'; // the labelled-PR listing is a search that can lag behind a fresh label
    core.setOutput('this-pr-status', status);
  }

  if (core.getBooleanInput('report') && !dryRun && !result.mirrored) {
    const label = conflictLabelFor(labels, core.getInput('conflict-label'));
    const failures = await report(reportApi(forge), result, label, { prefix: '#', noun: 'pull request' }, log);
    if (failures) core.warning(`${failures} pull request(s) could not be updated; the next run retries them`);
  }
}

run().catch((e: Error) => core.setFailed(e.message));
