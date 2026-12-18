// The GitLab `land` component's job: env → land → result file + summary.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseChecks, parseList } from '../core/compose.js';
import { land, landSummaryLines } from '../core/land.js';
import { approved, checkState, listCandidates, type GitLabForgeOptions } from './forge.js';

const env = (k: string, fallback = '') => process.env[k] ?? fallback;
const log = (m: string) => console.error(`land: ${m}`);

export async function run(): Promise<number> {
  const token = env('COMPOSE_TOKEN');
  if (!token) {
    log('COMPOSE_TOKEN is not set. It must be a PROTECTED variable, so this job only has it on a protected ref.');
    return 1;
  }
  const forge: GitLabForgeOptions = { apiUrl: env('CI_API_V4_URL'), projectId: env('CI_PROJECT_ID'), token, pipelineWaitMs: 0, log };
  if (!forge.apiUrl || !forge.projectId) {
    log('CI_API_V4_URL and CI_PROJECT_ID must be set');
    return 1;
  }
  const base = env('COMPOSE_BASE') || env('CI_DEFAULT_BRANCH', 'main');
  const dryRun = env('COMPOSE_DRY_RUN', 'true') === 'true';
  const resultFile = path.resolve(env('COMPOSE_RESULT_FILE') || path.join(env('CI_PROJECT_DIR', '.'), 'land-result.json'));

  const r = await land({
    repo: process.cwd(),
    base,
    branch: env('COMPOSE_BRANCH', 'compose'),
    labels: parseList(env('COMPOSE_LABELS', 'compose')),
    includeForks: env('COMPOSE_INCLUDE_FORKS') === 'true',
    checks: parseChecks(env('COMPOSE_CHECKS', 'require-passed')),
    generatedPaths: parseList(env('COMPOSE_GENERATED_PATHS')),
    mergeDrivers: env('COMPOSE_MERGE_DRIVERS'),
    dryRun,
    driversDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'drivers'),
    retryPauseMs: Number(env('COMPOSE_RETRY_SLEEP', '5')) * 1000,
    pushRemote: env('COMPOSE_PUSH_URL') || 'origin',
    secrets: [token],
    prefix: '!',
    noun: 'merge requests',
    headRef: (n) => `refs/merge-requests/${n}/head`,
    run: env('CI_PIPELINE_ID') ? `pipeline ${env('CI_PIPELINE_ID')} (${env('GITLAB_USER_LOGIN', 'unknown user')})` : undefined,
    forge: { listCandidates: (l) => listCandidates(forge, l), checkState: (c) => checkState(forge, c) },
    landForge: { approved: (n) => approved(forge, n) },
    requireProven: env('COMPOSE_REQUIRE_PROVEN', 'true') === 'true',
    requireApproved: env('COMPOSE_REQUIRE_APPROVED', 'false') === 'true',
    log,
  });

  await writeFile(resultFile, JSON.stringify(r, null, 2) + '\n');
  console.log(landSummaryLines(r, '!').join('\n'));
  return r.landed || r.reason === 'dry run' || r.reason === 'nothing to land' ? 0 : 1;
}

run().then(
  (code) => process.exit(code),
  (e: Error) => {
    log(`error: ${e.message}`);
    process.exit(1);
  },
);
