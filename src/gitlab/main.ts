// The GitLab component's job: env → compose (mirror of base if composing
// itself crashed) → result file + summary → report. Exit status is the
// compose/mirror outcome only; reporting failures are warnings.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compose, mirror, parseChecks, parseEmptyQueue, parseList, summaryLines } from '../core/compose.js';
import { conflictLabelFor, report } from '../core/report.js';
import type { ComposeResult } from '../core/types.js';
import { checkState, listCandidates, reportApi, type GitLabForgeOptions } from './forge.js';

const env = (k: string, fallback = '') => process.env[k] ?? fallback;
const log = (m: string) => console.error(`compose: ${m}`);

export async function run(): Promise<number> {
  const token = env('COMPOSE_TOKEN');
  if (!token) {
    log('COMPOSE_TOKEN is not set. It must be a PROTECTED variable, so this job only has it on a protected ref.');
    return 1;
  }
  const base = env('COMPOSE_BASE') || env('CI_DEFAULT_BRANCH', 'main');
  const branch = env('COMPOSE_BRANCH', 'compose');
  const labels = parseList(env('COMPOSE_LABELS', 'compose'));
  const dryRun = env('COMPOSE_DRY_RUN') === 'true';
  const resultFile = path.resolve(env('COMPOSE_RESULT_FILE') || path.join(env('CI_PROJECT_DIR', '.'), 'compose-result.json'));
  const forge: GitLabForgeOptions = {
    apiUrl: env('CI_API_V4_URL'),
    projectId: env('CI_PROJECT_ID'),
    token,
    reconcileReason: env('COMPOSE_RECONCILE_REASON') || undefined,
    pipelineWaitMs: Number(env('COMPOSE_PIPELINE_WAIT', '120')) * 1000,
    log,
  };
  if (!forge.apiUrl || !forge.projectId) {
    log('CI_API_V4_URL and CI_PROJECT_ID must be set');
    return 1;
  }
  // Push through a URL carrying the token; never configured as a remote,
  // never logged (scrubbed from git errors).
  const pushRemote = env('COMPOSE_PUSH_URL') || 'origin';
  const driversDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'drivers');
  const common = {
    repo: process.cwd(),
    base,
    branch,
    retryPauseMs: Number(env('COMPOSE_RETRY_SLEEP', '5')) * 1000,
    pushRemote,
    secrets: [token],
    restoreFromBase: [] as string[],
    rerootWhenRestoredPathsChange: false,
    log,
  };

  let result: ComposeResult;
  try {
    result = await compose({
      ...common,
      labels,
      includeForks: env('COMPOSE_INCLUDE_FORKS') === 'true',
      checks: parseChecks(env('COMPOSE_CHECKS', 'ignore')),
      generatedPaths: parseList(env('COMPOSE_GENERATED_PATHS')),
      mergeDrivers: env('COMPOSE_MERGE_DRIVERS'),
      emptyQueue: parseEmptyQueue(env('COMPOSE_EMPTY_QUEUE', 'mirror')),
      dryRun,
      driversDir,
      prefix: '!',
      noun: 'merge requests',
      headRef: (n) => `refs/merge-requests/${n}/head`,
      run: env('CI_PIPELINE_ID') ? `pipeline ${env('CI_PIPELINE_ID')} (${env('CI_PIPELINE_SOURCE', 'unknown source')})` : undefined,
      forge: { listCandidates: (l) => listCandidates(forge, l), checkState: (c) => checkState(forge, c) },
    });
  } catch (e) {
    if (dryRun) {
      log(`compose failed: ${(e as Error).message}`);
      return 1;
    }
    log(`composing failed (${(e as Error).message}); mirroring ${base} so the branch still deploys`);
    try {
      result = await mirror(common);
    } catch (e2) {
      log(`mirror failed: ${(e2 as Error).message}`);
      return 1;
    }
  }

  await writeFile(resultFile, JSON.stringify(result, null, 2) + '\n');
  console.log(summaryLines(result, '!').join('\n'));

  if (env('COMPOSE_REPORT', 'true') === 'true' && !dryRun && !result.mirrored) {
    const label = conflictLabelFor(labels, env('COMPOSE_CONFLICT_LABEL'));
    const failures = await report(reportApi(forge), result, label, { prefix: '!', noun: 'merge request' }, log);
    if (failures) log(`warning: ${failures} merge request(s) could not be updated; the next run retries them`);
  }
  return 0;
}

run().then(
  (code) => process.exit(code),
  (e: Error) => {
    log(`error: ${e.message}`);
    process.exit(1);
  },
);
