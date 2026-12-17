// Merge drivers: `<pattern> <driver>` per line, gitattributes pattern syntax.
// Two mechanisms behind one input:
//
//   union, sorted-union     real git merge drivers (textual, during the merge)
//   base, lockfile-*,       resolvers, run AFTER the merge stopped with
//   custom:<path>           conflicts, on the worktree where everything else
//                           is already merged — a lockfile tool needs the
//                           merged package.json next to it, and git invokes
//                           merge drivers on temp files before the worktree
//                           is updated.
//
// Rules go into the repository's info/attributes, never the tree, so a
// labelled PR cannot add a rule that waves its own conflicts through. Driver
// scripts ship with this action; a custom resolver is read from BASE's tree
// before any PR is merged, for the same reason.
import { execFile } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { git, gitOk } from './git.js';

const execFileAsync = promisify(execFile);

export const BUILTIN_RESOLVERS = ['base', 'lockfile-npm', 'lockfile-pnpm', 'lockfile-yarn'] as const;
export const TEXTUAL_DRIVERS = ['union', 'sorted-union'] as const;

export interface DriverRule {
  pattern: string;
  driver: string;
}

export function parseRules(text: string): DriverRule[] {
  const rules: DriverRule[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = /^(\S+)\s+(\S+)$/.exec(line);
    if (!m) throw new Error(`merge driver rule '${line}' must be '<pattern> <driver>'`);
    const driver = m[2]!;
    const known = (TEXTUAL_DRIVERS as readonly string[]).includes(driver) || (BUILTIN_RESOLVERS as readonly string[]).includes(driver) || driver.startsWith('custom:');
    if (!known) {
      throw new Error(`merge driver '${driver}' for '${m[1]}' is not one of union, sorted-union, base, lockfile-npm, lockfile-pnpm, lockfile-yarn, custom:<path>`);
    }
    rules.push({ pattern: m[1]!, driver });
  }
  return rules;
}

export interface InstalledDrivers {
  /** Resolver name per custom script id, e.g. custom-1 → /tmp/…/1 */
  customScripts: Map<string, string>;
}

/**
 * Write the rules into the worktree's info/attributes and register the
 * textual driver commands. Custom scripts are extracted from baseSha now,
 * before anything is merged.
 */
export async function installDrivers(worktree: string, rules: DriverRule[], driversDir: string, baseSha: string, tmp: string): Promise<InstalledDrivers> {
  const attributes = path.resolve(worktree, await git(worktree, ['rev-parse', '--git-path', 'info/attributes']));
  await mkdir(path.dirname(attributes), { recursive: true });
  await mkdir(path.join(tmp, 'custom'), { recursive: true });
  await git(worktree, ['config', 'merge.sorted-union.name', 'union, sorted']);
  await git(worktree, ['config', 'merge.sorted-union.driver', `bash '${path.join(driversDir, 'sorted-union')}' %O %A %B`]);

  const lines: string[] = [];
  const customScripts = new Map<string, string>();
  let n = 0;
  for (const { pattern, driver } of rules) {
    if ((TEXTUAL_DRIVERS as readonly string[]).includes(driver)) {
      lines.push(`${pattern} merge=${driver}`);
    } else if (driver.startsWith('custom:')) {
      n++;
      const source = driver.slice('custom:'.length);
      let content: string;
      try {
        content = await git(worktree, ['show', `${baseSha}:${source}`]);
      } catch {
        throw new Error(`merge driver '${driver}': ${source} not found on base`);
      }
      const script = path.join(tmp, 'custom', String(n));
      await writeFile(script, content + '\n');
      await chmod(script, 0o755);
      customScripts.set(`custom-${n}`, script);
      lines.push(`${pattern} compose-resolver=custom-${n}`);
    } else {
      lines.push(`${pattern} compose-resolver=${driver}`);
    }
  }
  await writeFile(attributes, lines.join('\n') + (lines.length ? '\n' : ''));
  return { customScripts };
}

/** The resolver name for a path, or "" when none applies. */
export async function resolverFor(worktree: string, file: string): Promise<string> {
  const out = await git(worktree, ['check-attr', 'compose-resolver', '--', file]);
  const value = out.replace(/^.*: compose-resolver: /, '');
  return value === 'unspecified' || value === 'unset' ? '' : value;
}

export async function unmergedPaths(worktree: string): Promise<string[]> {
  const out = await git(worktree, ['ls-files', '-u']);
  const paths = new Set<string>();
  for (const line of out.split('\n')) {
    if (!line) continue;
    paths.add(line.split('\t')[1]!);
  }
  return [...paths].sort();
}

async function takeFromBase(worktree: string, baseSha: string, p: string): Promise<void> {
  await git(worktree, ['rm', '-rfq', '--ignore-unmatch', '--', p]);
  if (await gitOk(worktree, ['rev-parse', '--verify', '--quiet', `${baseSha}:${p}`])) {
    await git(worktree, ['checkout', '--quiet', baseSha, '--', p]);
  }
}

export interface ResolveOptions {
  worktree: string;
  baseSha: string;
  /** Declared paths resolved whole to base's copy (generated-paths plus any always-restored path). */
  autoPaths: string[];
  driversDir: string;
  installed: InstalledDrivers;
  log: (m: string) => void;
}

export function isAutoResolved(p: string, autoPaths: string[]): boolean {
  return autoPaths.some((g) => p === g || p.startsWith(g + '/'));
}

/**
 * Resolve a conflicted merge IF every conflicting path has a way out: a
 * declared generated path (whole path back to base's copy, so a derived pair
 * stays consistent) or a resolver from the rules. Returns false, changing
 * nothing decisive, if anything else conflicts or a resolver fails.
 */
export async function resolveConflicts(o: ResolveOptions): Promise<boolean> {
  const unmerged = await unmergedPaths(o.worktree);
  if (unmerged.length === 0) return false; // failed for a reason other than a conflict
  for (const p of unmerged) {
    if (!isAutoResolved(p, o.autoPaths) && !(await resolverFor(o.worktree, p))) return false;
  }
  for (const g of o.autoPaths) {
    if (unmerged.some((p) => p === g || p.startsWith(g + '/'))) await takeFromBase(o.worktree, o.baseSha, g);
  }
  for (const p of unmerged) {
    if (isAutoResolved(p, o.autoPaths)) continue;
    const resolver = await resolverFor(o.worktree, p);
    if (resolver === 'base') {
      if (await gitOk(o.worktree, ['rev-parse', '--verify', '--quiet', `${o.baseSha}:${p}`])) {
        await git(o.worktree, ['checkout', '--quiet', o.baseSha, '--', p]);
      } else {
        await git(o.worktree, ['rm', '-q', '--', p]);
      }
    } else {
      const script = resolver.startsWith('custom-') ? o.installed.customScripts.get(resolver) : path.join(o.driversDir, `resolve-${resolver}`);
      if (!script) return false;
      try {
        await execFileAsync('bash', [script, p], { cwd: o.worktree, env: { ...process.env, COMPOSE_BASE_SHA: o.baseSha } });
      } catch (e) {
        o.log(`resolver ${resolver} failed on ${p}: ${(e as Error).message.split('\n')[0]}`);
        return false;
      }
      await git(o.worktree, ['add', '--', p]);
    }
    o.log(`resolved ${p} with ${resolver}`);
  }
  return (await unmergedPaths(o.worktree)).length === 0;
}
