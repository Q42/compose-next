// Thin git wrapper. Every call is `git -C dir …`; output is trimmed stdout.
// Secrets passed in `scrub` are masked in error text: git echoes remote URLs,
// tokens included, when a push fails.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class GitError extends Error {
  constructor(
    public readonly args: string[],
    public readonly stderr: string,
    public readonly code: number | string | null,
  ) {
    super(`git ${args.join(' ')} failed (${code}): ${stderr.trim()}`);
  }
}

export interface GitOptions {
  scrub?: string[];
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

export function scrub(text: string, secrets: string[] | undefined): string {
  let out = text;
  for (const s of secrets ?? []) {
    if (s) out = out.split(s).join('***');
  }
  return out;
}

export async function git(dir: string, args: string[], opts: GitOptions = {}): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: dir,
      env: { ...process.env, ...opts.env },
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
    });
    return stdout.replace(/\n$/, '');
  } catch (e) {
    const err = e as { stderr?: string; code?: number | string | null };
    throw new GitError(
      args.map((a) => scrub(a, opts.scrub)),
      scrub(err.stderr ?? String(e), opts.scrub),
      err.code ?? null,
    );
  }
}

export async function gitOk(dir: string, args: string[], opts: GitOptions = {}): Promise<boolean> {
  try {
    await git(dir, args, opts);
    return true;
  } catch {
    return false;
  }
}

/** The SHA a ref resolves to, or "" when it does not exist. */
export async function rev(dir: string, ref: string): Promise<string> {
  try {
    return await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{}`]);
  } catch {
    return '';
  }
}

export async function treeOf(dir: string, commit: string): Promise<string> {
  return git(dir, ['rev-parse', `${commit}^{tree}`]);
}

/** Retry a network-bound step: attempts with a growing pause between them. */
export async function retry<T>(attempts: number, pauseMs: number, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let n = 1; n <= attempts; n++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (n < attempts && pauseMs > 0) await new Promise((r) => setTimeout(r, n * pauseMs));
    }
  }
  throw last;
}

/**
 * Fetch base and (if it exists) the composed branch with explicit refspecs: a
 * CI clone is not always configured with +refs/heads/*:refs/remotes/origin/*,
 * and a refspec naming a missing branch fails the whole fetch. Unshallows,
 * because merges need merge bases.
 */
export async function fetchRefs(dir: string, base: string, branch: string, retryPauseMs: number): Promise<void> {
  const heads = await retry(3, retryPauseMs, () => git(dir, ['ls-remote', '--heads', 'origin', branch]));
  const specs = [`+refs/heads/${base}:refs/remotes/origin/${base}`];
  if (heads.trim()) {
    specs.push(`+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  } else {
    await gitOk(dir, ['update-ref', '-d', `refs/remotes/origin/${branch}`]);
  }
  await retry(3, retryPauseMs, () => git(dir, ['fetch', '--quiet', 'origin', ...specs]));
  if ((await git(dir, ['rev-parse', '--is-shallow-repository'])) === 'true') {
    await retry(3, retryPauseMs, () => git(dir, ['fetch', '--quiet', '--unshallow', 'origin']));
  }
}

/**
 * Push one commit to the branch, leasing on the tip this run read (empty:
 * the branch must not exist yet), so a concurrent run fails loudly instead
 * of one silently discarding the other's composition.
 */
export async function pushBranch(
  dir: string,
  remote: string,
  branch: string,
  commit: string,
  expectedTip: string,
  retryPauseMs: number,
  secrets: string[],
): Promise<void> {
  await retry(3, retryPauseMs, () =>
    git(dir, ['push', '--quiet', `--force-with-lease=refs/heads/${branch}:${expectedTip}`, remote, `${commit}:refs/heads/${branch}`], {
      scrub: secrets,
    }),
  );
}

export async function deleteBranch(dir: string, remote: string, branch: string, retryPauseMs: number, secrets: string[]): Promise<void> {
  await retry(3, retryPauseMs, () => git(dir, ['push', '--quiet', remote, '--delete', branch], { scrub: secrets }));
}
