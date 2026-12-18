import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);

// src/gitlab/main.ts
import { writeFile as writeFile2 } from "node:fs/promises";
import path3 from "node:path";
import { fileURLToPath } from "node:url";

// src/core/compose.ts
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path2 from "node:path";

// src/core/drivers.ts
import { execFile as execFile2 } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify as promisify2 } from "node:util";

// src/core/git.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var GitError = class extends Error {
  constructor(args, stderr, code) {
    super(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
    this.args = args;
    this.stderr = stderr;
    this.code = code;
  }
  args;
  stderr;
  code;
};
function scrub(text, secrets) {
  let out = text;
  for (const s of secrets ?? []) {
    if (s) out = out.split(s).join("***");
  }
  return out;
}
async function git(dir, args, opts = {}) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: dir,
      env: { ...process.env, ...opts.env },
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024
    });
    return stdout.replace(/\n$/, "");
  } catch (e) {
    const err = e;
    throw new GitError(
      args.map((a) => scrub(a, opts.scrub)),
      scrub(err.stderr ?? String(e), opts.scrub),
      err.code ?? null
    );
  }
}
async function gitOk(dir, args, opts = {}) {
  try {
    await git(dir, args, opts);
    return true;
  } catch {
    return false;
  }
}
async function rev(dir, ref) {
  try {
    return await git(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{}`]);
  } catch {
    return "";
  }
}
async function treeOf(dir, commit) {
  return git(dir, ["rev-parse", `${commit}^{tree}`]);
}
async function retry(attempts, pauseMs, fn) {
  let last;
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
async function fetchRefs(dir, base, branch, retryPauseMs) {
  const heads = await retry(3, retryPauseMs, () => git(dir, ["ls-remote", "--heads", "origin", branch]));
  const specs = [`+refs/heads/${base}:refs/remotes/origin/${base}`];
  if (heads.trim()) {
    specs.push(`+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  } else {
    await gitOk(dir, ["update-ref", "-d", `refs/remotes/origin/${branch}`]);
  }
  await retry(3, retryPauseMs, () => git(dir, ["fetch", "--quiet", "origin", ...specs]));
  if (await git(dir, ["rev-parse", "--is-shallow-repository"]) === "true") {
    await retry(3, retryPauseMs, () => git(dir, ["fetch", "--quiet", "--unshallow", "origin"]));
  }
}
async function pushBranch(dir, remote, branch, commit, expectedTip, retryPauseMs, secrets) {
  await retry(
    3,
    retryPauseMs,
    () => git(dir, ["push", "--quiet", `--force-with-lease=refs/heads/${branch}:${expectedTip}`, remote, `${commit}:refs/heads/${branch}`], {
      scrub: secrets
    })
  );
}
async function deleteBranch(dir, remote, branch, retryPauseMs, secrets) {
  await retry(3, retryPauseMs, () => git(dir, ["push", "--quiet", remote, "--delete", branch], { scrub: secrets }));
}

// src/core/drivers.ts
var execFileAsync2 = promisify2(execFile2);
var BUILTIN_RESOLVERS = ["base", "lockfile-npm", "lockfile-pnpm", "lockfile-yarn"];
var TEXTUAL_DRIVERS = ["union", "sorted-union"];
function parseRules(text) {
  const rules = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = /^(\S+)\s+(\S+)$/.exec(line);
    if (!m) throw new Error(`merge driver rule '${line}' must be '<pattern> <driver>'`);
    const driver = m[2];
    const known = TEXTUAL_DRIVERS.includes(driver) || BUILTIN_RESOLVERS.includes(driver) || driver.startsWith("custom:");
    if (!known) {
      throw new Error(`merge driver '${driver}' for '${m[1]}' is not one of union, sorted-union, base, lockfile-npm, lockfile-pnpm, lockfile-yarn, custom:<path>`);
    }
    rules.push({ pattern: m[1], driver });
  }
  return rules;
}
async function installDrivers(worktree, rules, driversDir, baseSha, tmp) {
  const attributes = path.resolve(worktree, await git(worktree, ["rev-parse", "--git-path", "info/attributes"]));
  await mkdir(path.dirname(attributes), { recursive: true });
  await mkdir(path.join(tmp, "custom"), { recursive: true });
  await git(worktree, ["config", "merge.sorted-union.name", "union, sorted"]);
  await git(worktree, ["config", "merge.sorted-union.driver", `bash '${path.join(driversDir, "sorted-union")}' %O %A %B`]);
  const lines = [];
  const customScripts = /* @__PURE__ */ new Map();
  let n = 0;
  for (const { pattern, driver } of rules) {
    if (TEXTUAL_DRIVERS.includes(driver)) {
      lines.push(`${pattern} merge=${driver}`);
    } else if (driver.startsWith("custom:")) {
      n++;
      const source = driver.slice("custom:".length);
      let content;
      try {
        content = await git(worktree, ["show", `${baseSha}:${source}`]);
      } catch {
        throw new Error(`merge driver '${driver}': ${source} not found on base`);
      }
      const script = path.join(tmp, "custom", String(n));
      await writeFile(script, content + "\n");
      await chmod(script, 493);
      customScripts.set(`custom-${n}`, script);
      lines.push(`${pattern} compose-resolver=custom-${n}`);
    } else {
      lines.push(`${pattern} compose-resolver=${driver}`);
    }
  }
  await writeFile(attributes, lines.join("\n") + (lines.length ? "\n" : ""));
  return { customScripts };
}
async function resolverFor(worktree, file) {
  const out = await git(worktree, ["check-attr", "compose-resolver", "--", file]);
  const value = out.replace(/^.*: compose-resolver: /, "");
  return value === "unspecified" || value === "unset" ? "" : value;
}
async function unmergedPaths(worktree) {
  const out = await git(worktree, ["ls-files", "-u"]);
  const paths = /* @__PURE__ */ new Set();
  for (const line of out.split("\n")) {
    if (!line) continue;
    paths.add(line.split("	")[1]);
  }
  return [...paths].sort();
}
async function takeFromBase(worktree, baseSha, p) {
  await git(worktree, ["rm", "-rfq", "--ignore-unmatch", "--", p]);
  if (await gitOk(worktree, ["rev-parse", "--verify", "--quiet", `${baseSha}:${p}`])) {
    await git(worktree, ["checkout", "--quiet", baseSha, "--", p]);
  }
}
function isAutoResolved(p, autoPaths) {
  return autoPaths.some((g) => p === g || p.startsWith(g + "/"));
}
async function resolveConflicts(o) {
  const unmerged = await unmergedPaths(o.worktree);
  if (unmerged.length === 0) return false;
  for (const p of unmerged) {
    if (!isAutoResolved(p, o.autoPaths) && !await resolverFor(o.worktree, p)) return false;
  }
  for (const g of o.autoPaths) {
    if (unmerged.some((p) => p === g || p.startsWith(g + "/"))) await takeFromBase(o.worktree, o.baseSha, g);
  }
  for (const p of unmerged) {
    if (isAutoResolved(p, o.autoPaths)) continue;
    const resolver = await resolverFor(o.worktree, p);
    if (resolver === "base") {
      if (await gitOk(o.worktree, ["rev-parse", "--verify", "--quiet", `${o.baseSha}:${p}`])) {
        await git(o.worktree, ["checkout", "--quiet", o.baseSha, "--", p]);
      } else {
        await git(o.worktree, ["rm", "-q", "--", p]);
      }
    } else {
      const script = resolver.startsWith("custom-") ? o.installed.customScripts.get(resolver) : path.join(o.driversDir, `resolve-${resolver}`);
      if (!script) return false;
      try {
        await execFileAsync2("bash", [script, p], { cwd: o.worktree, env: { ...process.env, COMPOSE_BASE_SHA: o.baseSha } });
      } catch (e) {
        o.log(`resolver ${resolver} failed on ${p}: ${e.message.split("\n")[0]}`);
        return false;
      }
      await git(o.worktree, ["add", "--", p]);
    }
    o.log(`resolved ${p} with ${resolver}`);
  }
  return (await unmergedPaths(o.worktree)).length === 0;
}

// src/core/message.ts
var short = (sha) => sha.slice(0, 7);
function parsePrevious(body, prefix, tip) {
  const out = /* @__PURE__ */ new Map();
  const re = new RegExp(`^Composed: \\${prefix}(\\d+) ([0-9a-f]{40})(?: since ([0-9a-f]{40}))?$`);
  for (const line of body.split("\n")) {
    const m = re.exec(line);
    if (m) out.set(Number(m[1]), { sha: m[2], since: m[3] ?? tip });
  }
  return out;
}
function describeConflicts(conflicts) {
  if (conflicts.length === 0) return "does not merge cleanly";
  return "conflicts on " + conflicts.map((c) => `${c.path} (with ${c.with.join(", ")})`).join(", ");
}
function commitMessage(m) {
  const p = m.prefix;
  const lines = [];
  const headline = `compose: ${m.base}@${short(m.baseSha)}`;
  lines.push(m.included.length > 0 ? `${headline} + ${m.included.map((c) => `${p}${c.number}`).join(" + ")}` : `${headline} (no ${m.noun} labelled)`);
  lines.push("", `base: ${m.base}@${m.baseSha}`);
  const fresh = m.included.filter((c) => !c.since && !c.stale);
  const unchanged = m.included.filter((c) => c.since && !c.stale);
  const stale = m.included.filter((c) => c.stale);
  if (fresh.length) {
    lines.push("included (new or updated):");
    for (const c of fresh) lines.push(`  - ${p}${c.number} ${c.title} (${short(c.sha)})`);
  }
  if (unchanged.length) {
    lines.push("included (unchanged):");
    for (const c of unchanged) lines.push(`  - ${p}${c.number} ${c.title} (${short(c.sha)}) \u2014 since ${short(c.since)}`);
  }
  if (stale.length) {
    lines.push("included (previously composed commit; newest not green yet):");
    for (const c of stale) {
      const detail = c.status ?? (c.checks && c.checks.length ? `${c.head_state}: ${c.checks.join(", ")}` : c.head_state);
      lines.push(`  - ${p}${c.number} ${c.title} (${short(c.sha)}) \u2014 newest ${short(c.head)} has checks ${detail}`);
    }
  }
  if (m.skipped.length) {
    lines.push("skipped (does not merge cleanly):");
    for (const s of m.skipped) lines.push(`  - ${p}${s.number} ${s.title} (${short(s.sha)}) \u2014 ${describeConflicts(s.conflicts)}`);
  }
  if (m.held.length) {
    lines.push("held back (checks not passed):");
    for (const h of m.held) {
      const detail = h.status ?? (h.checks && h.checks.length ? `${h.state}: ${h.checks.join(", ")}` : h.state);
      lines.push(`  - ${p}${h.number} ${h.title} (${short(h.sha)}) \u2014 checks ${detail}`);
    }
  }
  if (m.run) lines.push("", `recomputed by ${m.run}`);
  if (m.included.length) {
    lines.push("");
    for (const c of m.included) lines.push(`Composed: ${p}${c.number} ${c.sha}${c.since ? ` since ${c.since}` : ""}`);
  }
  return lines.join("\n") + "\n";
}

// src/core/compose.ts
var short2 = (sha) => sha.slice(0, 7);
async function pathTree(dir, commit, p) {
  try {
    return await git(dir, ["rev-parse", "--verify", "--quiet", `${commit}:${p}`]);
  } catch {
    return "none";
  }
}
async function chooseParent(dir, baseSha, tip, restored, reroot) {
  if (!tip) return baseSha;
  if (reroot) {
    for (const p of restored) {
      if (await pathTree(dir, tip, p) !== await pathTree(dir, baseSha, p)) return baseSha;
    }
  }
  return tip;
}
async function compose(o) {
  const { repo, base, branch, log: log2, prefix } = o;
  const rules = parseRules(o.mergeDrivers);
  await fetchRefs(repo, base, branch, o.retryPauseMs);
  const baseSha = await rev(repo, `refs/remotes/origin/${base}`);
  if (!baseSha) throw new Error(`origin/${base} not found`);
  const tip = await rev(repo, `refs/remotes/origin/${branch}`);
  const tipTree = tip ? await treeOf(repo, tip) : "";
  const previous = tip ? parsePrevious(await git(repo, ["log", "-1", "--format=%B", tip]), prefix, tip) : /* @__PURE__ */ new Map();
  const tmp = await mkdtemp(path2.join(os.tmpdir(), "compose-"));
  const wt = path2.join(tmp, "worktree");
  await git(repo, ["worktree", "add", "--quiet", "--detach", wt, baseSha]);
  try {
    return await composeIn(o, { wt, tmp, baseSha, tip, tipTree, previous, rules });
  } finally {
    await gitOk(repo, ["worktree", "remove", "--force", wt]);
    await rm(tmp, { recursive: true, force: true });
  }
}
async function composeIn(o, c) {
  const { wt, baseSha, tip, previous } = c;
  const { log: log2, prefix } = o;
  const autoPaths = [...o.restoreFromBase, ...o.generatedPaths.map((p) => p.trim().replace(/\/$/, "")).filter(Boolean)];
  const installed = await installDrivers(wt, c.rules, o.driversDir, baseSha, c.tmp);
  const found = /* @__PURE__ */ new Map();
  for (const label of o.labels) {
    try {
      for (const cand of await o.forge.listCandidates(label)) found.set(cand.number, cand);
    } catch (e) {
      log2(`warning: could not list ${o.noun} labelled '${label}' (${e.message}); composing without them`);
    }
  }
  let queue = [...found.values()].sort((a, b) => a.number - b.number);
  const forks = queue.filter((q) => q.fork);
  if (!o.includeForks && forks.length) {
    log2(`ignoring fork ${o.noun} ${forks.map((q) => prefix + q.number).join(", ")} (include-forks is false)`);
    queue = queue.filter((q) => !q.fork);
  }
  log2(`queue: ${queue.length ? queue.map((q) => prefix + q.number).join(", ") : "empty"}`);
  const included = [];
  const skipped = [];
  const held = [];
  const filesOf = /* @__PURE__ */ new Map();
  const resetTree = async () => {
    await gitOk(wt, ["merge", "--abort"]);
    await git(wt, ["reset", "--quiet", "--hard", "HEAD"]);
    await git(wt, ["clean", "-fdq"]);
  };
  const conflictDetails = async () => {
    const out = [];
    for (const p of await unmergedPaths(wt)) {
      if (isAutoResolved(p, autoPaths)) continue;
      const culprits = included.filter((i) => filesOf.get(i.number)?.has(p)).map((i) => `${prefix}${i.number}`);
      out.push({ path: p, with: culprits.length ? culprits : [o.base] });
    }
    return out;
  };
  const mergeHead = async (n, head) => {
    if (await gitOk(wt, ["merge", "--quiet", "--no-ff", "--no-edit", "-m", `Compose ${prefix}${n}`, head])) return true;
    if (await resolveConflicts({ worktree: wt, baseSha, autoPaths, driversDir: o.driversDir, installed, log: log2 })) {
      await git(wt, ["commit", "--quiet", "--no-edit"]);
      return true;
    }
    return false;
  };
  for (const cand of queue) {
    const n = cand.number;
    let sha = cand.sha;
    let stale;
    if (o.checks !== "ignore") {
      const cs = await o.forge.checkState(cand);
      const hold = o.checks === "hold-failed" ? cs.state === "failed" : cs.state !== "passed";
      if (hold) {
        const prev = previous.get(n);
        if (o.checks === "require-passed" && prev?.sha === sha) {
          log2(`${prefix}${n}: checks ${cs.state} on ${short2(sha)}, but it was composed last time; keeping it`);
        } else if (o.checks === "require-passed" && prev && o.allowStale !== false) {
          log2(`${prefix}${n}: checks ${cs.state} on ${short2(sha)}; composing ${short2(prev.sha)} (previously composed) instead`);
          stale = { head: sha, state: cs };
          sha = prev.sha;
        } else {
          log2(`${prefix}${n}: checks ${cs.state} on ${short2(sha)}; holding it back`);
          held.push({ number: n, sha, title: cand.title, url: cand.url, state: cs.state, ...cs.checks && { checks: cs.checks }, ...cs.status !== void 0 && { status: cs.status } });
          continue;
        }
      }
    }
    const local = `refs/compose/${n}`;
    const fetched = await gitOk(wt, ["fetch", "--quiet", "origin", `+${stale ? sha : o.headRef(n)}:${local}`]) || await gitOk(wt, ["fetch", "--quiet", "origin", `+${stale ? sha : o.headRef(n)}:${local}`]);
    if (!fetched) {
      if (stale) {
        log2(`${prefix}${n}: previously composed ${short2(sha)} is no longer fetchable; holding it back`);
        held.push({ number: n, sha: stale.head, title: cand.title, url: cand.url, state: stale.state.state, ...stale.state.checks && { checks: stale.state.checks }, ...stale.state.status !== void 0 && { status: stale.state.status } });
      } else {
        log2(`${prefix}${n}: cannot fetch ${o.headRef(n)}; skipping`);
        skipped.push({ number: n, sha, title: cand.title, url: cand.url, conflicts: [] });
      }
      continue;
    }
    const head = await rev(wt, local) || sha;
    if (await mergeHead(n, head)) {
      let mergeBase = baseSha;
      try {
        mergeBase = await git(wt, ["merge-base", baseSha, head]);
      } catch {
      }
      const changed = (await git(wt, ["diff", "--name-only", mergeBase, head])).split("\n").filter(Boolean);
      filesOf.set(n, new Set(changed));
      const prev = previous.get(n);
      const entry = { number: n, sha: head, title: cand.title, url: cand.url };
      if (prev?.sha === head) entry.since = prev.since;
      if (stale) {
        entry.stale = true;
        entry.head = stale.head;
        entry.head_state = stale.state.state;
        if (stale.state.checks) entry.checks = stale.state.checks;
        if (stale.state.status !== void 0) entry.status = stale.state.status;
      }
      included.push(entry);
      log2(`${prefix}${n}: merged (${changed.length} files)`);
    } else {
      const conflicts = await conflictDetails();
      await resetTree();
      skipped.push({ number: n, sha: head, title: cand.title, url: cand.url, conflicts });
      log2(`${prefix}${n}: does not merge cleanly (${conflicts.length ? conflicts.map((k) => k.path).join(", ") : "no conflicting path reported"}); skipping`);
    }
  }
  for (const p of o.restoreFromBase) {
    await git(wt, ["rm", "-rfq", "--ignore-unmatch", "--", p]);
    if (await gitOk(wt, ["rev-parse", "--verify", "--quiet", `${baseSha}:${p}`])) await git(wt, ["checkout", "--quiet", baseSha, "--", p]);
  }
  const tree = await git(wt, ["write-tree"]);
  const result = (changed, pushed, deleted, commit2) => ({
    branch: o.branch,
    base: o.base,
    base_sha: baseSha,
    tree,
    commit: commit2,
    changed,
    pushed,
    deleted,
    mirrored: false,
    included,
    skipped,
    held
  });
  if (included.length === 0 && o.emptyQueue === "delete") {
    if (!tip) {
      log2(`nothing to compose and ${o.branch} does not exist \u2014 nothing to do`);
      return result(false, false, false, "");
    }
    if (o.dryRun) {
      log2(`nothing to compose \u2014 would delete ${o.branch} (dry run)`);
      return result(true, false, false, "");
    }
    await deleteBranch(o.repo, o.pushRemote, o.branch, o.retryPauseMs, o.secrets);
    log2(`nothing to compose \u2014 deleted ${o.branch}`);
    return result(true, false, true, "");
  }
  if (included.length === 0) log2(`nothing merged \u2014 ${o.branch} mirrors ${o.base}`);
  if (tree === c.tipTree) {
    log2(`composed tree ${short2(tree)} is already on ${o.branch} \u2014 nothing to do`);
    return result(false, false, false, tip);
  }
  const parent = await chooseParent(wt, baseSha, tip, o.restoreFromBase, o.rerootWhenRestoredPathsChange);
  if (tip && parent !== tip) log2(`${o.base}'s restored paths changed since the last composition; re-rooting ${o.branch} on ${o.base}`);
  const message = commitMessage({ prefix, base: o.base, baseSha, included, skipped, held, noun: o.noun, run: o.run });
  const commit = await git(wt, ["commit-tree", tree, "-p", parent, "-m", message]);
  if (o.dryRun) {
    log2(`composed tree ${short2(tree)} differs from ${o.branch} \u2014 not pushing (dry run)`);
    return result(true, false, false, commit);
  }
  await pushBranch(o.repo, o.pushRemote, o.branch, commit, tip, o.retryPauseMs, o.secrets);
  log2(`pushed ${short2(commit)} to ${o.branch}`);
  return result(true, true, false, commit);
}
async function mirror(o) {
  await fetchRefs(o.repo, o.base, o.branch, o.retryPauseMs);
  const baseSha = await rev(o.repo, `refs/remotes/origin/${o.base}`);
  if (!baseSha) throw new Error(`origin/${o.base} not found`);
  const tree = await treeOf(o.repo, baseSha);
  const tip = await rev(o.repo, `refs/remotes/origin/${o.branch}`);
  const tipTree = tip ? await treeOf(o.repo, tip) : "";
  const result = (changed, pushed, commit2) => ({
    branch: o.branch,
    base: o.base,
    base_sha: baseSha,
    tree,
    commit: commit2,
    changed,
    pushed,
    deleted: false,
    mirrored: true,
    included: [],
    skipped: [],
    held: []
  });
  if (tree === tipTree) {
    o.log(`${o.branch} already mirrors ${o.base}`);
    return result(false, false, tip);
  }
  const parent = await chooseParent(o.repo, baseSha, tip, o.restoreFromBase, o.rerootWhenRestoredPathsChange);
  const commit = await git(o.repo, ["commit-tree", tree, "-p", parent, "-m", `compose: mirror ${o.base}@${short2(baseSha)} after a failed compose
`]);
  await pushBranch(o.repo, o.pushRemote, o.branch, commit, tip, o.retryPauseMs, o.secrets);
  o.log(`pushed ${short2(commit)} to ${o.branch} (mirror of ${o.base})`);
  return result(true, true, commit);
}
function summaryLines(r, prefix) {
  const lines = [`Composed ${r.branch} from ${r.base}@${short2(r.base_sha)}`];
  for (const i of r.included) {
    lines.push(`  included  ${prefix}${i.number} (${short2(i.sha)}) ${i.title}`);
    if (i.stale) lines.push(`            at its previously composed commit; newest ${short2(i.head)} has checks ${i.status ?? i.head_state}${i.checks?.length ? `: ${i.checks.join(", ")}` : ""}`);
  }
  for (const s of r.skipped) {
    const why = s.conflicts.length ? "conflicts on " + s.conflicts.map((k) => `${k.path} (with ${k.with.join(", ")})`).join(", ") : "does not merge cleanly";
    lines.push(`  skipped   ${prefix}${s.number} (${short2(s.sha)}) ${s.title} \u2014 ${why}`);
  }
  for (const h of r.held) lines.push(`  held back ${prefix}${h.number} (${short2(h.sha)}) ${h.title} \u2014 checks ${h.status ?? h.state}${h.checks?.length ? `: ${h.checks.join(", ")}` : ""}`);
  if (r.mirrored) lines.push(`  composing failed \u2014 ${r.branch} mirrors ${r.base}`);
  else if (r.included.length === 0) lines.push(r.deleted ? `  nothing labelled \u2014 ${r.branch} deleted` : `  nothing merged \u2014 ${r.branch} mirrors ${r.base}`);
  lines.push(r.pushed ? `  pushed ${short2(r.commit)}` : r.changed ? "  tree changed \u2014 not pushed (dry run or deleted)" : "  tree unchanged \u2014 nothing pushed");
  return lines;
}
function parseList(text) {
  return text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
}
function parseChecks(value) {
  if (value === "ignore" || value === "hold-failed" || value === "require-passed") return value;
  throw new Error(`checks must be one of ignore, hold-failed, require-passed (got '${value}')`);
}
function parseEmptyQueue(value) {
  if (value === "mirror" || value === "delete") return value;
  throw new Error(`empty-queue must be mirror or delete (got '${value}')`);
}

// src/core/report.ts
function marker(label, sha) {
  return `<!-- compose-next:${label}:head=${sha} -->`;
}
function conflictLabelFor(labels, explicit) {
  return explicit.trim() || `${labels[0] ?? "compose"}-conflict`;
}
function conflictBody(s, branch, base, w) {
  const head = `### Not on \`${branch}\` \u2014 \`${s.sha.slice(0, 7)}\` does not merge cleanly

\`${branch}\` is recomputed as \`${base}\` plus every open ${w.noun} carrying a composing label. This one was skipped, so its changes are **not** there; the rest of the queue is unaffected.

`;
  if (s.conflicts.length === 0) {
    return head + "The merge failed without reporting a conflicting path (the head may not have been fetchable). Push again to retry.\n\nThe label is removed automatically once it merges.";
  }
  const others = [...new Set(s.conflicts.flatMap((c) => c.with))].filter((x) => x !== base);
  const paths = s.conflicts.map((c) => `
- \`${c.path}\` \u2014 with ${c.with.map((x) => x === base ? `\`${base}\`` : x).join(", ")}`).join("");
  const advice = others.length === 0 ? `Rebase onto \`${base}\` and push to retry.` : `The numbered ${w.noun}s above are in the queue ahead of this one, so rebasing onto \`${base}\` alone will not clear those conflicts \u2014 resolve against their branches, or wait for them to land, then rebase and push to retry.`;
  return `${head}Conflicting paths:
${paths}

${advice}

The label is removed automatically once it merges.`;
}
async function report(api2, r, label, w, log2) {
  let failures = 0;
  const attempt = async (what, fn) => {
    try {
      await fn();
    } catch (e) {
      failures++;
      log2(`warning: ${what} (${e.message}); the next run retries`);
    }
  };
  for (const i of r.included) {
    await attempt(`${w.prefix}${i.number}: could not clear ${label}`, async () => {
      if (await api2.hasLabel(i.number, label)) {
        await api2.removeLabel(i.number, label);
        log2(`${w.prefix}${i.number}: cleared ${label}`);
      }
    });
  }
  for (const s of r.skipped) {
    await attempt(`${w.prefix}${s.number}: could not add ${label}`, async () => {
      if (!await api2.hasLabel(s.number, label)) {
        await api2.addLabel(s.number, label);
        log2(`${w.prefix}${s.number}: labelled ${label}`);
      }
    });
    await attempt(`${w.prefix}${s.number}: could not comment`, async () => {
      const m = marker(label, s.sha);
      if ((await api2.comments(s.number)).some((b) => b.includes(m))) return;
      await api2.comment(s.number, `${conflictBody(s, r.branch, r.base, w)}

${m}`);
      log2(`${w.prefix}${s.number}: commented on ${s.sha.slice(0, 7)}`);
    });
  }
  return failures;
}

// src/gitlab/forge.ts
async function api(o, method, path4, body) {
  const f = o.fetch ?? fetch;
  const res = await f(`${o.apiUrl}/projects/${encodeURIComponent(o.projectId)}/${path4}`, {
    method,
    headers: { "PRIVATE-TOKEN": o.token, ...body !== void 0 && { "Content-Type": "application/json" } },
    ...body !== void 0 && { body: JSON.stringify(body) }
  });
  if (!res.ok) throw new Error(`${method} ${path4} \u2192 HTTP ${res.status}`);
  const text = await res.text();
  return { data: text ? JSON.parse(text) : null, next: res.headers.get("x-next-page") ?? "" };
}
async function all(o, path4, query) {
  const items = [];
  let page = "1";
  while (page) {
    const sep = path4.includes("?") ? "&" : "?";
    const r = await api(o, "GET", `${path4}${sep}${query}${query ? "&" : ""}per_page=100&page=${page}`);
    items.push(...r.data ?? []);
    page = r.next;
  }
  return items;
}
async function listCandidates(o, label) {
  const mrs = await all(o, "merge_requests", `state=opened&scope=all&labels=${encodeURIComponent(label)}`);
  return mrs.map((m) => ({ number: m.iid, sha: m.sha, title: m.title, url: m.web_url, fork: String(m.source_project_id ?? o.projectId) !== String(o.projectId) }));
}
function stateFromPipeline(status) {
  if (status === void 0) return { state: "unknown", status: "" };
  if (status === "success") return { state: "passed", status };
  if (status === "failed") return { state: "failed", status };
  if (status === "") return { state: "unknown", status };
  return { state: "pending", status };
}
async function headPipelineStatus(o, c) {
  try {
    const pipelines = await all(o, `merge_requests/${c.number}/pipelines`, "");
    return pipelines.find((p) => p.sha === c.sha)?.status ?? "";
  } catch {
    return void 0;
  }
}
async function checkState(o, c) {
  let cs = stateFromPipeline(await headPipelineStatus(o, c));
  if (cs.state === "pending" && o.reconcileReason === `!${c.number}`) {
    const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let waited = 0;
    while (cs.state === "pending" && waited < o.pipelineWaitMs) {
      await sleep(5e3);
      waited += 5e3;
      cs = stateFromPipeline(await headPipelineStatus(o, c));
    }
    o.log(`!${c.number}: requested this reconcile; waited ${Math.round(waited / 1e3)}s for its pipeline (${cs.status || "none"})`);
  }
  return cs;
}
function reportApi(o) {
  return {
    async hasLabel(n, label) {
      const { data } = await api(o, "GET", `merge_requests/${n}`);
      return (data.labels ?? []).includes(label);
    },
    async addLabel(n, label) {
      await api(o, "PUT", `merge_requests/${n}`, { add_labels: label });
    },
    async removeLabel(n, label) {
      await api(o, "PUT", `merge_requests/${n}`, { remove_labels: label });
    },
    async comments(n) {
      const { data } = await api(o, "GET", `merge_requests/${n}/notes?per_page=100&sort=desc`);
      return data.map((x) => x.body);
    },
    async comment(n, body) {
      await api(o, "POST", `merge_requests/${n}/notes`, { body });
    }
  };
}

// src/gitlab/main.ts
var env = (k, fallback = "") => process.env[k] ?? fallback;
var log = (m) => console.error(`compose: ${m}`);
async function run() {
  const token = env("COMPOSE_TOKEN");
  if (!token) {
    log("COMPOSE_TOKEN is not set. It must be a PROTECTED variable, so this job only has it on a protected ref.");
    return 1;
  }
  const base = env("COMPOSE_BASE") || env("CI_DEFAULT_BRANCH", "main");
  const branch = env("COMPOSE_BRANCH", "compose");
  const labels = parseList(env("COMPOSE_LABELS", "compose"));
  const dryRun = env("COMPOSE_DRY_RUN") === "true";
  const resultFile = path3.resolve(env("COMPOSE_RESULT_FILE") || path3.join(env("CI_PROJECT_DIR", "."), "compose-result.json"));
  const forge = {
    apiUrl: env("CI_API_V4_URL"),
    projectId: env("CI_PROJECT_ID"),
    token,
    reconcileReason: env("COMPOSE_RECONCILE_REASON") || void 0,
    pipelineWaitMs: Number(env("COMPOSE_PIPELINE_WAIT", "120")) * 1e3,
    log
  };
  if (!forge.apiUrl || !forge.projectId) {
    log("CI_API_V4_URL and CI_PROJECT_ID must be set");
    return 1;
  }
  const pushRemote = env("COMPOSE_PUSH_URL") || "origin";
  const driversDir = path3.resolve(path3.dirname(fileURLToPath(import.meta.url)), "..", "..", "drivers");
  const common = {
    repo: process.cwd(),
    base,
    branch,
    retryPauseMs: Number(env("COMPOSE_RETRY_SLEEP", "5")) * 1e3,
    pushRemote,
    secrets: [token],
    restoreFromBase: [],
    rerootWhenRestoredPathsChange: false,
    log
  };
  let result;
  try {
    result = await compose({
      ...common,
      labels,
      includeForks: env("COMPOSE_INCLUDE_FORKS") === "true",
      checks: parseChecks(env("COMPOSE_CHECKS", "ignore")),
      generatedPaths: parseList(env("COMPOSE_GENERATED_PATHS")),
      mergeDrivers: env("COMPOSE_MERGE_DRIVERS"),
      emptyQueue: parseEmptyQueue(env("COMPOSE_EMPTY_QUEUE", "mirror")),
      dryRun,
      driversDir,
      prefix: "!",
      noun: "merge requests",
      headRef: (n) => `refs/merge-requests/${n}/head`,
      run: env("CI_PIPELINE_ID") ? `pipeline ${env("CI_PIPELINE_ID")} (${env("CI_PIPELINE_SOURCE", "unknown source")})` : void 0,
      forge: { listCandidates: (l) => listCandidates(forge, l), checkState: (c) => checkState(forge, c) }
    });
  } catch (e) {
    if (dryRun) {
      log(`compose failed: ${e.message}`);
      return 1;
    }
    log(`composing failed (${e.message}); mirroring ${base} so the branch still deploys`);
    try {
      result = await mirror(common);
    } catch (e2) {
      log(`mirror failed: ${e2.message}`);
      return 1;
    }
  }
  await writeFile2(resultFile, JSON.stringify(result, null, 2) + "\n");
  console.log(summaryLines(result, "!").join("\n"));
  if (env("COMPOSE_REPORT", "true") === "true" && !dryRun && !result.mirrored) {
    const label = conflictLabelFor(labels, env("COMPOSE_CONFLICT_LABEL"));
    const failures = await report(reportApi(forge), result, label, { prefix: "!", noun: "merge request" }, log);
    if (failures) log(`warning: ${failures} merge request(s) could not be updated; the next run retries them`);
  }
  return 0;
}
run().then(
  (code) => process.exit(code),
  (e) => {
    log(`error: ${e.message}`);
    process.exit(1);
  }
);
export {
  run
};
