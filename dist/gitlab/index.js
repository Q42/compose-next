import { createRequire as __WEBPACK_EXTERNAL_createRequire } from "module";
/******/ // The require scope
/******/ var __nccwpck_require__ = {};
/******/ 
/************************************************************************/
/******/ /* webpack/runtime/compat get default export */
/******/ (() => {
/******/ 	// getDefaultExport function for compatibility with non-harmony modules
/******/ 	__nccwpck_require__.n = (module) => {
/******/ 		var getter = module && module.__esModule ?
/******/ 			() => (module['default']) :
/******/ 			() => (module);
/******/ 		__nccwpck_require__.d(getter, { a: getter });
/******/ 		return getter;
/******/ 	};
/******/ })();
/******/ 
/******/ /* webpack/runtime/define property getters */
/******/ (() => {
/******/ 	// define getter functions for harmony exports
/******/ 	__nccwpck_require__.d = (exports, definition) => {
/******/ 		for(var key in definition) {
/******/ 			if(__nccwpck_require__.o(definition, key) && !__nccwpck_require__.o(exports, key)) {
/******/ 				Object.defineProperty(exports, key, { enumerable: true, get: definition[key] });
/******/ 			}
/******/ 		}
/******/ 	};
/******/ })();
/******/ 
/******/ /* webpack/runtime/hasOwnProperty shorthand */
/******/ (() => {
/******/ 	__nccwpck_require__.o = (obj, prop) => (Object.prototype.hasOwnProperty.call(obj, prop))
/******/ })();
/******/ 
/******/ /* webpack/runtime/compat */
/******/ 
/******/ if (typeof __nccwpck_require__ !== 'undefined') __nccwpck_require__.ab = new URL('.', import.meta.url).pathname.slice(import.meta.url.match(/^file:\/\/\/\w:/) ? 1 : 0, -1) + "/";
/******/ 
/************************************************************************/
var __webpack_exports__ = {};

// EXPORTS
__nccwpck_require__.d(__webpack_exports__, {
  e: () => (/* binding */ run)
});

;// CONCATENATED MODULE: external "node:fs/promises"
const promises_namespaceObject = __WEBPACK_EXTERNAL_createRequire(import.meta.url)("node:fs/promises");
;// CONCATENATED MODULE: external "node:path"
const external_node_path_namespaceObject = __WEBPACK_EXTERNAL_createRequire(import.meta.url)("node:path");
var external_node_path_default = /*#__PURE__*/__nccwpck_require__.n(external_node_path_namespaceObject);
;// CONCATENATED MODULE: external "node:url"
const external_node_url_namespaceObject = __WEBPACK_EXTERNAL_createRequire(import.meta.url)("node:url");
;// CONCATENATED MODULE: external "node:os"
const external_node_os_namespaceObject = __WEBPACK_EXTERNAL_createRequire(import.meta.url)("node:os");
var external_node_os_default = /*#__PURE__*/__nccwpck_require__.n(external_node_os_namespaceObject);
;// CONCATENATED MODULE: external "node:child_process"
const external_node_child_process_namespaceObject = __WEBPACK_EXTERNAL_createRequire(import.meta.url)("node:child_process");
;// CONCATENATED MODULE: external "node:util"
const external_node_util_namespaceObject = __WEBPACK_EXTERNAL_createRequire(import.meta.url)("node:util");
;// CONCATENATED MODULE: ./src/core/git.ts
// Thin git wrapper. Every call is `git -C dir …`; output is trimmed stdout.
// Secrets passed in `scrub` are masked in error text: git echoes remote URLs,
// tokens included, when a push fails.


const execFileAsync = (0,external_node_util_namespaceObject.promisify)(external_node_child_process_namespaceObject.execFile);
class GitError extends Error {
    args;
    stderr;
    code;
    constructor(args, stderr, code) {
        super(`git ${args.join(' ')} failed (${code}): ${stderr.trim()}`);
        this.args = args;
        this.stderr = stderr;
        this.code = code;
    }
}
function scrub(text, secrets) {
    let out = text;
    for (const s of secrets ?? []) {
        if (s)
            out = out.split(s).join('***');
    }
    return out;
}
async function git(dir, args, opts = {}) {
    try {
        const { stdout } = await execFileAsync('git', args, {
            cwd: dir,
            env: { ...process.env, ...opts.env },
            maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
        });
        return stdout.replace(/\n$/, '');
    }
    catch (e) {
        const err = e;
        throw new GitError(args.map((a) => scrub(a, opts.scrub)), scrub(err.stderr ?? String(e), opts.scrub), err.code ?? null);
    }
}
async function gitOk(dir, args, opts = {}) {
    try {
        await git(dir, args, opts);
        return true;
    }
    catch {
        return false;
    }
}
/** The SHA a ref resolves to, or "" when it does not exist. */
async function rev(dir, ref) {
    try {
        return await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{}`]);
    }
    catch {
        return '';
    }
}
async function treeOf(dir, commit) {
    return git(dir, ['rev-parse', `${commit}^{tree}`]);
}
/** Retry a network-bound step: attempts with a growing pause between them. */
async function retry(attempts, pauseMs, fn) {
    let last;
    for (let n = 1; n <= attempts; n++) {
        try {
            return await fn();
        }
        catch (e) {
            last = e;
            if (n < attempts && pauseMs > 0)
                await new Promise((r) => setTimeout(r, n * pauseMs));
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
async function fetchRefs(dir, base, branch, retryPauseMs) {
    const heads = await retry(3, retryPauseMs, () => git(dir, ['ls-remote', '--heads', 'origin', branch]));
    const specs = [`+refs/heads/${base}:refs/remotes/origin/${base}`];
    if (heads.trim()) {
        specs.push(`+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    }
    else {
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
async function pushBranch(dir, remote, branch, commit, expectedTip, retryPauseMs, secrets) {
    await retry(3, retryPauseMs, () => git(dir, ['push', '--quiet', `--force-with-lease=refs/heads/${branch}:${expectedTip}`, remote, `${commit}:refs/heads/${branch}`], {
        scrub: secrets,
    }));
}
async function deleteBranch(dir, remote, branch, retryPauseMs, secrets) {
    await retry(3, retryPauseMs, () => git(dir, ['push', '--quiet', remote, '--delete', branch], { scrub: secrets }));
}

;// CONCATENATED MODULE: ./src/core/drivers.ts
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





const drivers_execFileAsync = (0,external_node_util_namespaceObject.promisify)(external_node_child_process_namespaceObject.execFile);
const BUILTIN_RESOLVERS = ['base', 'lockfile-npm', 'lockfile-pnpm', 'lockfile-yarn'];
const TEXTUAL_DRIVERS = ['union', 'sorted-union'];
function parseRules(text) {
    const rules = [];
    for (const raw of text.split('\n')) {
        const line = raw.replace(/#.*$/, '').trim();
        if (!line)
            continue;
        const m = /^(\S+)\s+(\S+)$/.exec(line);
        if (!m)
            throw new Error(`merge driver rule '${line}' must be '<pattern> <driver>'`);
        const driver = m[2];
        const known = TEXTUAL_DRIVERS.includes(driver) || BUILTIN_RESOLVERS.includes(driver) || driver.startsWith('custom:');
        if (!known) {
            throw new Error(`merge driver '${driver}' for '${m[1]}' is not one of union, sorted-union, base, lockfile-npm, lockfile-pnpm, lockfile-yarn, custom:<path>`);
        }
        rules.push({ pattern: m[1], driver });
    }
    return rules;
}
/**
 * Write the rules into the worktree's info/attributes and register the
 * textual driver commands. Custom scripts are extracted from baseSha now,
 * before anything is merged.
 */
async function installDrivers(worktree, rules, driversDir, baseSha, tmp) {
    const attributes = external_node_path_default().resolve(worktree, await git(worktree, ['rev-parse', '--git-path', 'info/attributes']));
    await (0,promises_namespaceObject.mkdir)(external_node_path_default().dirname(attributes), { recursive: true });
    await (0,promises_namespaceObject.mkdir)(external_node_path_default().join(tmp, 'custom'), { recursive: true });
    await git(worktree, ['config', 'merge.sorted-union.name', 'union, sorted']);
    await git(worktree, ['config', 'merge.sorted-union.driver', `bash '${external_node_path_default().join(driversDir, 'sorted-union')}' %O %A %B`]);
    const lines = [];
    const customScripts = new Map();
    let n = 0;
    for (const { pattern, driver } of rules) {
        if (TEXTUAL_DRIVERS.includes(driver)) {
            lines.push(`${pattern} merge=${driver}`);
        }
        else if (driver.startsWith('custom:')) {
            n++;
            const source = driver.slice('custom:'.length);
            let content;
            try {
                content = await git(worktree, ['show', `${baseSha}:${source}`]);
            }
            catch {
                throw new Error(`merge driver '${driver}': ${source} not found on base`);
            }
            const script = external_node_path_default().join(tmp, 'custom', String(n));
            await (0,promises_namespaceObject.writeFile)(script, content + '\n');
            await (0,promises_namespaceObject.chmod)(script, 0o755);
            customScripts.set(`custom-${n}`, script);
            lines.push(`${pattern} compose-resolver=custom-${n}`);
        }
        else {
            lines.push(`${pattern} compose-resolver=${driver}`);
        }
    }
    await (0,promises_namespaceObject.writeFile)(attributes, lines.join('\n') + (lines.length ? '\n' : ''));
    return { customScripts };
}
/** The resolver name for a path, or "" when none applies. */
async function resolverFor(worktree, file) {
    const out = await git(worktree, ['check-attr', 'compose-resolver', '--', file]);
    const value = out.replace(/^.*: compose-resolver: /, '');
    return value === 'unspecified' || value === 'unset' ? '' : value;
}
async function unmergedPaths(worktree) {
    const out = await git(worktree, ['ls-files', '-u']);
    const paths = new Set();
    for (const line of out.split('\n')) {
        if (!line)
            continue;
        paths.add(line.split('\t')[1]);
    }
    return [...paths].sort();
}
async function takeFromBase(worktree, baseSha, p) {
    await git(worktree, ['rm', '-rfq', '--ignore-unmatch', '--', p]);
    if (await gitOk(worktree, ['rev-parse', '--verify', '--quiet', `${baseSha}:${p}`])) {
        await git(worktree, ['checkout', '--quiet', baseSha, '--', p]);
    }
}
function isAutoResolved(p, autoPaths) {
    return autoPaths.some((g) => p === g || p.startsWith(g + '/'));
}
/**
 * Resolve a conflicted merge IF every conflicting path has a way out: a
 * declared generated path (whole path back to base's copy, so a derived pair
 * stays consistent) or a resolver from the rules. Returns false, changing
 * nothing decisive, if anything else conflicts or a resolver fails.
 */
async function resolveConflicts(o) {
    const unmerged = await unmergedPaths(o.worktree);
    if (unmerged.length === 0)
        return false; // failed for a reason other than a conflict
    for (const p of unmerged) {
        if (!isAutoResolved(p, o.autoPaths) && !(await resolverFor(o.worktree, p)))
            return false;
    }
    for (const g of o.autoPaths) {
        if (unmerged.some((p) => p === g || p.startsWith(g + '/')))
            await takeFromBase(o.worktree, o.baseSha, g);
    }
    for (const p of unmerged) {
        if (isAutoResolved(p, o.autoPaths))
            continue;
        const resolver = await resolverFor(o.worktree, p);
        if (resolver === 'base') {
            if (await gitOk(o.worktree, ['rev-parse', '--verify', '--quiet', `${o.baseSha}:${p}`])) {
                await git(o.worktree, ['checkout', '--quiet', o.baseSha, '--', p]);
            }
            else {
                await git(o.worktree, ['rm', '-q', '--', p]);
            }
        }
        else {
            const script = resolver.startsWith('custom-') ? o.installed.customScripts.get(resolver) : external_node_path_default().join(o.driversDir, `resolve-${resolver}`);
            if (!script)
                return false;
            try {
                await drivers_execFileAsync('bash', [script, p], { cwd: o.worktree, env: { ...process.env, COMPOSE_BASE_SHA: o.baseSha } });
            }
            catch (e) {
                o.log(`resolver ${resolver} failed on ${p}: ${e.message.split('\n')[0]}`);
                return false;
            }
            await git(o.worktree, ['add', '--', p]);
        }
        o.log(`resolved ${p} with ${resolver}`);
    }
    return (await unmergedPaths(o.worktree)).length === 0;
}

;// CONCATENATED MODULE: ./src/core/message.ts
const message_short = (sha) => sha.slice(0, 7);
/** Trailers `Composed: #<n> <sha>[ since <commit>]` out of a tip's message. */
function parsePrevious(body, prefix, tip) {
    const out = new Map();
    const re = new RegExp(`^Composed: \\${prefix}(\\d+) ([0-9a-f]{40})(?: since ([0-9a-f]{40}))?$`);
    for (const line of body.split('\n')) {
        const m = re.exec(line);
        if (m)
            out.set(Number(m[1]), { sha: m[2], since: m[3] ?? tip });
    }
    return out;
}
function describeConflicts(conflicts) {
    if (conflicts.length === 0)
        return 'does not merge cleanly';
    return 'conflicts on ' + conflicts.map((c) => `${c.path} (with ${c.with.join(', ')})`).join(', ');
}
function commitMessage(m) {
    const p = m.prefix;
    const lines = [];
    const headline = `compose: ${m.base}@${message_short(m.baseSha)}`;
    lines.push(m.included.length > 0 ? `${headline} + ${m.included.map((c) => `${p}${c.number}`).join(' + ')}` : `${headline} (no ${m.noun} labelled)`);
    lines.push('', `base: ${m.base}@${m.baseSha}`);
    const fresh = m.included.filter((c) => !c.since && !c.stale);
    const unchanged = m.included.filter((c) => c.since && !c.stale);
    const stale = m.included.filter((c) => c.stale);
    if (fresh.length) {
        lines.push('included (new or updated):');
        for (const c of fresh)
            lines.push(`  - ${p}${c.number} ${c.title} (${message_short(c.sha)})`);
    }
    if (unchanged.length) {
        lines.push('included (unchanged):');
        for (const c of unchanged)
            lines.push(`  - ${p}${c.number} ${c.title} (${message_short(c.sha)}) — since ${message_short(c.since)}`);
    }
    if (stale.length) {
        lines.push('included (previously composed commit; newest not green yet):');
        for (const c of stale) {
            const detail = c.status ?? (c.checks && c.checks.length ? `${c.head_state}: ${c.checks.join(', ')}` : c.head_state);
            lines.push(`  - ${p}${c.number} ${c.title} (${message_short(c.sha)}) — newest ${message_short(c.head)} has checks ${detail}`);
        }
    }
    if (m.skipped.length) {
        lines.push('skipped (does not merge cleanly):');
        for (const s of m.skipped)
            lines.push(`  - ${p}${s.number} ${s.title} (${message_short(s.sha)}) — ${describeConflicts(s.conflicts)}`);
    }
    if (m.held.length) {
        lines.push('held back (checks not passed):');
        for (const h of m.held) {
            const detail = h.status ?? (h.checks && h.checks.length ? `${h.state}: ${h.checks.join(', ')}` : h.state);
            lines.push(`  - ${p}${h.number} ${h.title} (${message_short(h.sha)}) — checks ${detail}`);
        }
    }
    if (m.run)
        lines.push('', `recomputed by ${m.run}`);
    if (m.included.length) {
        lines.push('');
        for (const c of m.included)
            lines.push(`Composed: ${p}${c.number} ${c.sha}${c.since ? ` since ${c.since}` : ''}`);
    }
    return lines.join('\n') + '\n';
}

;// CONCATENATED MODULE: ./src/core/compose.ts
// Recompute `branch` as origin/`base` plus every open PR carrying one of the
// labels, merged in ascending number, and push the result when — and only
// when — its tree changed. SPEC.md is the contract; both flows call this with
// their own forge functions and policy.
//
// The branch is derived and disposable. COMPOSING ALWAYS SUCCEEDS: everything
// that can go wrong per PR affects that PR only; an empty queue composes to a
// mirror of base. The one fatal outcome is being unable to push the branch,
// because deploying a stale one would ship content nobody asked for.
//
// Merges are REAL merges (--no-ff) in a scratch worktree, so a PR stacked on
// another queued PR merges as just the difference between them. Only the
// resulting TREE is published, as one commit with no link to any PR commit.






const compose_short = (sha) => sha.slice(0, 7);
async function pathTree(dir, commit, p) {
    try {
        return await git(dir, ['rev-parse', '--verify', '--quiet', `${commit}:${p}`]);
    }
    catch {
        return 'none';
    }
}
/**
 * The parent of the next composed commit: the previous tip, so every push is
 * a fast-forward and `git log` is the audit trail — unless a restored path
 * (base's workflows) changed since the last composition and the forge's
 * token may not push that diff; then re-root on base for this run.
 */
async function chooseParent(dir, baseSha, tip, restored, reroot) {
    if (!tip)
        return baseSha;
    if (reroot) {
        for (const p of restored) {
            if ((await pathTree(dir, tip, p)) !== (await pathTree(dir, baseSha, p)))
                return baseSha;
        }
    }
    return tip;
}
async function compose(o) {
    const { repo, base, branch, log, prefix } = o;
    const rules = parseRules(o.mergeDrivers);
    await fetchRefs(repo, base, branch, o.retryPauseMs);
    const baseSha = await rev(repo, `refs/remotes/origin/${base}`);
    if (!baseSha)
        throw new Error(`origin/${base} not found`);
    const tip = await rev(repo, `refs/remotes/origin/${branch}`);
    const tipTree = tip ? await treeOf(repo, tip) : '';
    // What the previous composition merged, from the tip's trailers: the memory
    // that lets `checks: require-passed` keep a PR at its last green commit.
    const previous = tip ? parsePrevious(await git(repo, ['log', '-1', '--format=%B', tip]), prefix, tip) : new Map();
    const tmp = await (0,promises_namespaceObject.mkdtemp)(external_node_path_default().join(external_node_os_default().tmpdir(), 'compose-'));
    const wt = external_node_path_default().join(tmp, 'worktree');
    await git(repo, ['worktree', 'add', '--quiet', '--detach', wt, baseSha]);
    try {
        return await composeIn(o, { wt, tmp, baseSha, tip, tipTree, previous, rules });
    }
    finally {
        await gitOk(repo, ['worktree', 'remove', '--force', wt]);
        await (0,promises_namespaceObject.rm)(tmp, { recursive: true, force: true });
    }
}
async function composeIn(o, c) {
    const { wt, baseSha, tip, previous } = c;
    const { log, prefix } = o;
    const autoPaths = [...o.restoreFromBase, ...o.generatedPaths.map((p) => p.trim().replace(/\/$/, '')).filter(Boolean)];
    const installed = await installDrivers(wt, c.rules, o.driversDir, baseSha, c.tmp);
    // ── the queue: open PRs carrying ANY label, oldest first ──────────────────
    // One listing per label, unioned. Ascending number, so composition order is
    // stable and obvious and a long-lived PR is not displaced by a newcomer. A
    // listing that fails is not worth failing over: the next run retries.
    const found = new Map();
    for (const label of o.labels) {
        try {
            for (const cand of await o.forge.listCandidates(label))
                found.set(cand.number, cand);
        }
        catch (e) {
            log(`warning: could not list ${o.noun} labelled '${label}' (${e.message}); composing without them`);
        }
    }
    let queue = [...found.values()].sort((a, b) => a.number - b.number);
    const forks = queue.filter((q) => q.fork);
    if (!o.includeForks && forks.length) {
        log(`ignoring fork ${o.noun} ${forks.map((q) => prefix + q.number).join(', ')} (include-forks is false)`);
        queue = queue.filter((q) => !q.fork);
    }
    log(`queue: ${queue.length ? queue.map((q) => prefix + q.number).join(', ') : 'empty'}`);
    // ── merge the queue ──────────────────────────────────────────────────────
    const included = [];
    const skipped = [];
    const held = [];
    const filesOf = new Map();
    const resetTree = async () => {
        await gitOk(wt, ['merge', '--abort']);
        await git(wt, ['reset', '--quiet', '--hard', 'HEAD']);
        await git(wt, ['clean', '-fdq']);
    };
    // Read while the failed merge is still in the index: per conflicted path,
    // the queue PRs merged ahead that also changed it, or base when none did.
    // The advice differs: a conflict with base clears by rebasing; one with a
    // queued PR does not.
    const conflictDetails = async () => {
        const out = [];
        for (const p of await unmergedPaths(wt)) {
            if (isAutoResolved(p, autoPaths))
                continue;
            const culprits = included.filter((i) => filesOf.get(i.number)?.has(p)).map((i) => `${prefix}${i.number}`);
            out.push({ path: p, with: culprits.length ? culprits : [o.base] });
        }
        return out;
    };
    const mergeHead = async (n, head) => {
        if (await gitOk(wt, ['merge', '--quiet', '--no-ff', '--no-edit', '-m', `Compose ${prefix}${n}`, head]))
            return true;
        if (await resolveConflicts({ worktree: wt, baseSha, autoPaths, driversDir: o.driversDir, installed, log })) {
            await git(wt, ['commit', '--quiet', '--no-edit']);
            return true;
        }
        return false;
    };
    for (const cand of queue) {
        const n = cand.number;
        let sha = cand.sha;
        let stale;
        if (o.checks !== 'ignore') {
            const cs = await o.forge.checkState(cand);
            const hold = o.checks === 'hold-failed' ? cs.state === 'failed' : cs.state !== 'passed';
            if (hold) {
                const prev = previous.get(n);
                if (o.checks === 'require-passed' && prev?.sha === sha) {
                    // Composed last time at this very commit; its checks are being
                    // re-run. Keeping it is the no-flapping rule applied to itself.
                    log(`${prefix}${n}: checks ${cs.state} on ${compose_short(sha)}, but it was composed last time; keeping it`);
                }
                else if (o.checks === 'require-passed' && prev) {
                    log(`${prefix}${n}: checks ${cs.state} on ${compose_short(sha)}; composing ${compose_short(prev.sha)} (previously composed) instead`);
                    stale = { head: sha, state: cs };
                    sha = prev.sha;
                }
                else {
                    log(`${prefix}${n}: checks ${cs.state} on ${compose_short(sha)}; holding it back`);
                    held.push({ number: n, sha, title: cand.title, url: cand.url, state: cs.state, ...(cs.checks && { checks: cs.checks }), ...(cs.status !== undefined && { status: cs.status }) });
                    continue;
                }
            }
        }
        // The forge exposes every PR's head under a read-only ref in the base
        // repository, forks included. Forced: the local ref survives between runs
        // on a reused checkout and the PR may have been rebased since. A
        // previously composed commit is fetched by SHA; after a force-push it may
        // no longer be reachable, which holds the PR rather than skipping it.
        const local = `refs/compose/${n}`;
        const fetched = await gitOk(wt, ['fetch', '--quiet', 'origin', `+${stale ? sha : o.headRef(n)}:${local}`]) || (await gitOk(wt, ['fetch', '--quiet', 'origin', `+${stale ? sha : o.headRef(n)}:${local}`]));
        if (!fetched) {
            if (stale) {
                log(`${prefix}${n}: previously composed ${compose_short(sha)} is no longer fetchable; holding it back`);
                held.push({ number: n, sha: stale.head, title: cand.title, url: cand.url, state: stale.state.state, ...(stale.state.checks && { checks: stale.state.checks }), ...(stale.state.status !== undefined && { status: stale.state.status }) });
            }
            else {
                log(`${prefix}${n}: cannot fetch ${o.headRef(n)}; skipping`);
                skipped.push({ number: n, sha, title: cand.title, url: cand.url, conflicts: [] });
            }
            continue;
        }
        const head = (await rev(wt, local)) || sha;
        if (await mergeHead(n, head)) {
            let mergeBase = baseSha;
            try {
                mergeBase = await git(wt, ['merge-base', baseSha, head]);
            }
            catch {
                /* unrelated histories: attribute everything */
            }
            const changed = (await git(wt, ['diff', '--name-only', mergeBase, head])).split('\n').filter(Boolean);
            filesOf.set(n, new Set(changed));
            const prev = previous.get(n);
            const entry = { number: n, sha: head, title: cand.title, url: cand.url };
            if (prev?.sha === head)
                entry.since = prev.since;
            if (stale) {
                entry.stale = true;
                entry.head = stale.head;
                entry.head_state = stale.state.state;
                if (stale.state.checks)
                    entry.checks = stale.state.checks;
                if (stale.state.status !== undefined)
                    entry.status = stale.state.status;
            }
            included.push(entry);
            log(`${prefix}${n}: merged (${changed.length} files)`);
        }
        else {
            const conflicts = await conflictDetails();
            await resetTree();
            skipped.push({ number: n, sha: head, title: cand.title, url: cand.url, conflicts });
            log(`${prefix}${n}: does not merge cleanly (${conflicts.length ? conflicts.map((k) => k.path).join(', ') : 'no conflicting path reported'}); skipping`);
        }
    }
    // The published tree carries base's copy of every restored path, whatever
    // the PRs did to them: a labelled PR changes what the branch builds, never
    // what the workflows that build it do.
    for (const p of o.restoreFromBase) {
        await git(wt, ['rm', '-rfq', '--ignore-unmatch', '--', p]);
        if (await gitOk(wt, ['rev-parse', '--verify', '--quiet', `${baseSha}:${p}`]))
            await git(wt, ['checkout', '--quiet', baseSha, '--', p]);
    }
    const tree = await git(wt, ['write-tree']);
    // ── publish ──────────────────────────────────────────────────────────────
    const result = (changed, pushed, deleted, commit) => ({
        branch: o.branch, base: o.base, base_sha: baseSha, tree, commit, changed, pushed, deleted, mirrored: false, included, skipped, held,
    });
    if (included.length === 0 && o.emptyQueue === 'delete') {
        if (!tip) {
            log(`nothing to compose and ${o.branch} does not exist — nothing to do`);
            return result(false, false, false, '');
        }
        if (o.dryRun) {
            log(`nothing to compose — would delete ${o.branch} (dry run)`);
            return result(true, false, false, '');
        }
        await deleteBranch(o.repo, o.pushRemote, o.branch, o.retryPauseMs, o.secrets);
        log(`nothing to compose — deleted ${o.branch}`);
        return result(true, false, true, '');
    }
    if (included.length === 0)
        log(`nothing merged — ${o.branch} mirrors ${o.base}`);
    if (tree === c.tipTree) {
        log(`composed tree ${compose_short(tree)} is already on ${o.branch} — nothing to do`);
        return result(false, false, false, tip);
    }
    const parent = await chooseParent(wt, baseSha, tip, o.restoreFromBase, o.rerootWhenRestoredPathsChange);
    if (tip && parent !== tip)
        log(`${o.base}'s restored paths changed since the last composition; re-rooting ${o.branch} on ${o.base}`);
    const message = commitMessage({ prefix, base: o.base, baseSha, included, skipped, held, noun: o.noun, run: o.run });
    const commit = await git(wt, ['commit-tree', tree, '-p', parent, '-m', message]);
    if (o.dryRun) {
        log(`composed tree ${compose_short(tree)} differs from ${o.branch} — not pushing (dry run)`);
        return result(true, false, false, commit);
    }
    // The one genuinely fatal step: without this push, the branch still points
    // at an earlier composition and everything downstream would deploy that.
    await pushBranch(o.repo, o.pushRemote, o.branch, commit, tip, o.retryPauseMs, o.secrets);
    log(`pushed ${compose_short(commit)} to ${o.branch}`);
    return result(true, true, false, commit);
}
/**
 * Point the branch at base's tree: the fallback for a compose that failed for
 * a reason other than a PR not merging. An environment tracking base is wrong;
 * one silently stuck on a composition whose PRs have since changed is worse,
 * because nothing about it looks broken. Still appended on the current tip.
 */
async function mirror(o) {
    await fetchRefs(o.repo, o.base, o.branch, o.retryPauseMs);
    const baseSha = await rev(o.repo, `refs/remotes/origin/${o.base}`);
    if (!baseSha)
        throw new Error(`origin/${o.base} not found`);
    const tree = await treeOf(o.repo, baseSha);
    const tip = await rev(o.repo, `refs/remotes/origin/${o.branch}`);
    const tipTree = tip ? await treeOf(o.repo, tip) : '';
    const result = (changed, pushed, commit) => ({
        branch: o.branch, base: o.base, base_sha: baseSha, tree, commit, changed, pushed, deleted: false, mirrored: true, included: [], skipped: [], held: [],
    });
    if (tree === tipTree) {
        o.log(`${o.branch} already mirrors ${o.base}`);
        return result(false, false, tip);
    }
    const parent = await chooseParent(o.repo, baseSha, tip, o.restoreFromBase, o.rerootWhenRestoredPathsChange);
    const commit = await git(o.repo, ['commit-tree', tree, '-p', parent, '-m', `compose: mirror ${o.base}@${compose_short(baseSha)} after a failed compose\n`]);
    await pushBranch(o.repo, o.pushRemote, o.branch, commit, tip, o.retryPauseMs, o.secrets);
    o.log(`pushed ${compose_short(commit)} to ${o.branch} (mirror of ${o.base})`);
    return result(true, true, commit);
}
/** One line per PR for the job log / summary, so "why isn't mine on it?" is answerable from the run. */
function summaryLines(r, prefix) {
    const lines = [`Composed ${r.branch} from ${r.base}@${compose_short(r.base_sha)}`];
    for (const i of r.included) {
        lines.push(`  included  ${prefix}${i.number} (${compose_short(i.sha)}) ${i.title}`);
        if (i.stale)
            lines.push(`            at its previously composed commit; newest ${compose_short(i.head)} has checks ${i.status ?? i.head_state}${i.checks?.length ? `: ${i.checks.join(', ')}` : ''}`);
    }
    for (const s of r.skipped) {
        const why = s.conflicts.length ? 'conflicts on ' + s.conflicts.map((k) => `${k.path} (with ${k.with.join(', ')})`).join(', ') : 'does not merge cleanly';
        lines.push(`  skipped   ${prefix}${s.number} (${compose_short(s.sha)}) ${s.title} — ${why}`);
    }
    for (const h of r.held)
        lines.push(`  held back ${prefix}${h.number} (${compose_short(h.sha)}) ${h.title} — checks ${h.status ?? h.state}${h.checks?.length ? `: ${h.checks.join(', ')}` : ''}`);
    if (r.mirrored)
        lines.push(`  composing failed — ${r.branch} mirrors ${r.base}`);
    else if (r.included.length === 0)
        lines.push(r.deleted ? `  nothing labelled — ${r.branch} deleted` : `  nothing merged — ${r.branch} mirrors ${r.base}`);
    lines.push(r.pushed ? `  pushed ${compose_short(r.commit)}` : r.changed ? '  tree changed — not pushed (dry run or deleted)' : '  tree unchanged — nothing pushed');
    return lines;
}
/** Shared input parsing for both entrypoints. */
function parseList(text) {
    return text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
}
function parseChecks(value) {
    if (value === 'ignore' || value === 'hold-failed' || value === 'require-passed')
        return value;
    throw new Error(`checks must be one of ignore, hold-failed, require-passed (got '${value}')`);
}
function parseEmptyQueue(value) {
    if (value === 'mirror' || value === 'delete')
        return value;
    throw new Error(`empty-queue must be mirror or delete (got '${value}')`);
}

;// CONCATENATED MODULE: ./src/core/report.ts
function marker(label, sha) {
    return `<!-- compose-next:${label}:head=${sha} -->`;
}
function conflictLabelFor(labels, explicit) {
    return explicit.trim() || `${labels[0] ?? 'compose'}-conflict`;
}
/** The human half of the notice; the advice has to match the cause. */
function conflictBody(s, branch, base, w) {
    const head = `### Not on \`${branch}\` — \`${s.sha.slice(0, 7)}\` does not merge cleanly\n\n` +
        `\`${branch}\` is recomputed as \`${base}\` plus every open ${w.noun} carrying a composing label. ` +
        `This one was skipped, so its changes are **not** there; the rest of the queue is unaffected.\n\n`;
    if (s.conflicts.length === 0) {
        return head + 'The merge failed without reporting a conflicting path (the head may not have been fetchable). Push again to retry.\n\nThe label is removed automatically once it merges.';
    }
    const others = [...new Set(s.conflicts.flatMap((c) => c.with))].filter((x) => x !== base);
    const paths = s.conflicts.map((c) => `\n- \`${c.path}\` — with ${c.with.map((x) => (x === base ? `\`${base}\`` : x)).join(', ')}`).join('');
    const advice = others.length === 0
        ? `Rebase onto \`${base}\` and push to retry.`
        : `The numbered ${w.noun}s above are in the queue ahead of this one, so rebasing onto \`${base}\` alone will not clear those conflicts — resolve against their branches, or wait for them to land, then rebase and push to retry.`;
    return `${head}Conflicting paths:\n${paths}\n\n${advice}\n\nThe label is removed automatically once it merges.`;
}
/** Returns how many PRs could not be updated. */
async function report(api, r, label, w, log) {
    let failures = 0;
    const attempt = async (what, fn) => {
        try {
            await fn();
        }
        catch (e) {
            failures++;
            log(`warning: ${what} (${e.message}); the next run retries`);
        }
    };
    for (const i of r.included) {
        await attempt(`${w.prefix}${i.number}: could not clear ${label}`, async () => {
            if (await api.hasLabel(i.number, label)) {
                await api.removeLabel(i.number, label);
                log(`${w.prefix}${i.number}: cleared ${label}`);
            }
        });
    }
    for (const s of r.skipped) {
        await attempt(`${w.prefix}${s.number}: could not add ${label}`, async () => {
            if (!(await api.hasLabel(s.number, label))) {
                await api.addLabel(s.number, label);
                log(`${w.prefix}${s.number}: labelled ${label}`);
            }
        });
        await attempt(`${w.prefix}${s.number}: could not comment`, async () => {
            const m = marker(label, s.sha);
            if ((await api.comments(s.number)).some((b) => b.includes(m)))
                return;
            await api.comment(s.number, `${conflictBody(s, r.branch, r.base, w)}\n\n${m}`);
            log(`${w.prefix}${s.number}: commented on ${s.sha.slice(0, 7)}`);
        });
    }
    return failures;
}

;// CONCATENATED MODULE: ./src/gitlab/forge.ts
async function api(o, method, path, body) {
    const f = o.fetch ?? fetch;
    const res = await f(`${o.apiUrl}/projects/${encodeURIComponent(o.projectId)}/${path}`, {
        method,
        headers: { 'PRIVATE-TOKEN': o.token, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!res.ok)
        throw new Error(`${method} ${path} → HTTP ${res.status}`);
    const text = await res.text();
    return { data: (text ? JSON.parse(text) : null), next: res.headers.get('x-next-page') ?? '' };
}
/** Every page of a collection; X-Next-Page is empty on the last one. */
async function forge_all(o, path, query) {
    const items = [];
    let page = '1';
    while (page) {
        const sep = path.includes('?') ? '&' : '?';
        const r = await api(o, 'GET', `${path}${sep}${query}${query ? '&' : ''}per_page=100&page=${page}`);
        items.push(...(r.data ?? []));
        page = r.next;
    }
    return items;
}
/** One query per label: GitLab reads `labels=a,b` as AND. */
async function listCandidates(o, label) {
    const mrs = await forge_all(o, 'merge_requests', `state=opened&scope=all&labels=${encodeURIComponent(label)}`);
    return mrs.map((m) => ({ number: m.iid, sha: m.sha, title: m.title, url: m.web_url, fork: String(m.source_project_id ?? o.projectId) !== String(o.projectId) }));
}
/**
 *   passed   pipeline status `success`
 *   failed   `failed`
 *   pending  anything else that exists (running, manual, canceled, …)
 *   unknown  no pipeline for the head SHA, or the API could not be read
 */
function stateFromPipeline(status) {
    if (status === undefined)
        return { state: 'unknown', status: '' };
    if (status === 'success')
        return { state: 'passed', status };
    if (status === 'failed')
        return { state: 'failed', status };
    if (status === '')
        return { state: 'unknown', status };
    return { state: 'pending', status };
}
async function headPipelineStatus(o, c) {
    try {
        // Matched on SHA: right after a push the newest pipeline can belong to the previous commit.
        const pipelines = await forge_all(o, `merge_requests/${c.number}/pipelines`, '');
        return pipelines.find((p) => p.sha === c.sha)?.status ?? '';
    }
    catch {
        return undefined;
    }
}
/**
 * A reconcile requested from an MR pipeline arrives while that pipeline is
 * still `running`: the request job is part of it. So the MR that asked is
 * waited for, briefly, rather than composed at its previous commit and left
 * for the schedule.
 */
async function checkState(o, c) {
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
function reportApi(o) {
    return {
        async hasLabel(n, label) {
            const { data } = await api(o, 'GET', `merge_requests/${n}`);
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
            const { data } = await api(o, 'GET', `merge_requests/${n}/notes?per_page=100&sort=desc`);
            return data.map((x) => x.body);
        },
        async comment(n, body) {
            await api(o, 'POST', `merge_requests/${n}/notes`, { body });
        },
    };
}

;// CONCATENATED MODULE: ./src/gitlab/main.ts
// The GitLab component's job: env → compose (mirror of base if composing
// itself crashed) → result file + summary → report. Exit status is the
// compose/mirror outcome only; reporting failures are warnings.






const env = (k, fallback = '') => process.env[k] ?? fallback;
const log = (m) => console.error(`compose: ${m}`);
async function run() {
    const token = env('COMPOSE_TOKEN');
    if (!token) {
        log('COMPOSE_TOKEN is not set. It must be a PROTECTED variable, so this job only has it on a protected ref.');
        return 1;
    }
    const base = env('COMPOSE_BASE') || env('CI_DEFAULT_BRANCH', 'main');
    const branch = env('COMPOSE_BRANCH', 'compose');
    const labels = parseList(env('COMPOSE_LABELS', 'compose'));
    const dryRun = env('COMPOSE_DRY_RUN') === 'true';
    const resultFile = external_node_path_default().resolve(env('COMPOSE_RESULT_FILE') || external_node_path_default().join(env('CI_PROJECT_DIR', '.'), 'compose-result.json'));
    const forge = {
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
    const driversDir = external_node_path_default().resolve(external_node_path_default().dirname((0,external_node_url_namespaceObject.fileURLToPath)(import.meta.url)), '..', '..', 'drivers');
    const common = {
        repo: process.cwd(),
        base,
        branch,
        retryPauseMs: Number(env('COMPOSE_RETRY_SLEEP', '5')) * 1000,
        pushRemote,
        secrets: [token],
        restoreFromBase: [],
        rerootWhenRestoredPathsChange: false,
        log,
    };
    let result;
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
    }
    catch (e) {
        if (dryRun) {
            log(`compose failed: ${e.message}`);
            return 1;
        }
        log(`composing failed (${e.message}); mirroring ${base} so the branch still deploys`);
        try {
            result = await mirror(common);
        }
        catch (e2) {
            log(`mirror failed: ${e2.message}`);
            return 1;
        }
    }
    await (0,promises_namespaceObject.writeFile)(resultFile, JSON.stringify(result, null, 2) + '\n');
    console.log(summaryLines(result, '!').join('\n'));
    if (env('COMPOSE_REPORT', 'true') === 'true' && !dryRun && !result.mirrored) {
        const label = conflictLabelFor(labels, env('COMPOSE_CONFLICT_LABEL'));
        const failures = await report(reportApi(forge), result, label, { prefix: '!', noun: 'merge request' }, log);
        if (failures)
            log(`warning: ${failures} merge request(s) could not be updated; the next run retries them`);
    }
    return 0;
}
run().then((code) => process.exit(code), (e) => {
    log(`error: ${e.message}`);
    process.exit(1);
});

var __webpack_exports__run = __webpack_exports__.e;
export { __webpack_exports__run as run };
