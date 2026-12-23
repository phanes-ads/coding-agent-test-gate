// @ts-check
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkDefinition, commandsOf } from "./baseline.mjs";
import { loadConfig, mustBeDefined, requiredChecks, resolveCheck } from "./config.mjs";
import { isTestAsset, namedFiles, snapshot, weakenings } from "./integrity.mjs";
import { runCheck } from "./run.mjs";

/** Installed dependencies: git ignores them, the tests need them. They are linked, never copied. */
const DEPENDENCIES = new Set(["node_modules", ".venv", "venv", "vendor"]);

/** @param {string} cwd @param {string[]} args @param {Record<string, string>} [extra] environment */
function git(cwd, args, extra) {
  const env = { ...process.env, ...extra };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_PREFIX", ...(extra ? [] : ["GIT_INDEX_FILE"])]) if (!extra?.[k]) delete env[k];
  return execFileSync("git", args, { cwd, env, maxBuffer: 256 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).toString();
}

/** @param {string} root @param {string[]} args */
const list = (root, args) => git(root, args).split("\0").filter(Boolean);

/** Writes the tree of a commit into `to`, without touching the project's index or its list of work trees. @param {string} top @param {string} ref @param {string} to @param {string} scratch */
function exportTree(top, ref, to, scratch) {
  const index = { GIT_INDEX_FILE: path.join(scratch, `index-${path.basename(to)}`) };
  git(top, ["read-tree", ref], index);
  git(top, ["checkout-index", "-a", "-f", `--prefix=${to.split(path.sep).join("/")}/`], index);
}

/** @param {string} from @param {string} to */
function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

/** Links the dependencies and copies the .env files that git ignores. @param {string} top @param {string} to @param {string[]} links collects what was linked */
function bringIgnored(top, to, links) {
  for (const entry of list(top, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])) {
    const rel = entry.replace(/\/$/, "");
    const base = rel.split("/").pop() || "";
    const target = path.join(to, rel);
    if (entry.endsWith("/") && DEPENDENCIES.has(base) && !fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(path.join(top, rel), target, "junction");
      links.push(target);
    } else if (/^\.env(\.|$)/.test(base) && !entry.endsWith("/")) copy(path.join(top, rel), target);
  }
}

/** The part of a result that belongs in a CI report. @param {any} r */
const short = (r) => ({ name: r.name, command: r.command, ok: r.ok, reason: r.reason, counts: r.counts, failures: r.failures, ...(r.evidence ? { evidence: r.evidence } : {}) });

/**
 * Judges a change from the outside, against its base (normally the target branch of a pull request):
 *  1. every required check of the base AND of the change must pass on the change, freshly run;
 *  2. a check may not be rewritten or removed, and the tests may not prove less than on the base;
 *  3. when existing tests were changed or deleted, the OLD tests are run against the NEW code: that is what shows
 *     that a test was adapted to a bug.
 * `allowTestChanges` turns 2 and 3 into notes: a person has reviewed them. It never excuses a failing check.
 * @param {{root: string, base: string, checks?: string[], allowTestChanges?: boolean}} args
 */
export async function runCi({ root, base, checks = [], allowTestChanges = false }) {
  let mergeBase;
  let top;
  try {
    top = path.resolve(root, git(root, ["rev-parse", "--show-toplevel"]).trim());
    mergeBase = git(root, ["merge-base", base, "HEAD"]).trim();
  } catch {
    throw new Error(`cannot compare with "${base}": not a git repository, an unknown ref, or a shallow clone (in GitHub Actions use actions/checkout with fetch-depth: 0)`);
  }
  const prefix = git(root, ["rev-parse", "--show-prefix"]).trim();
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-ci-")));
  /** @type {string[]} */
  const links = [];
  try {
    const baseTop = path.join(scratch, "base");
    fs.mkdirSync(baseTop);
    exportTree(top, mergeBase, baseTop, scratch);
    const baseRoot = path.join(baseTop, prefix);
    fs.mkdirSync(baseRoot, { recursive: true });

    const config = loadConfig(root);
    const baseConfig = loadConfig(baseRoot);
    /** @param {import("./config.mjs").Config} c */
    const required = (c) => (checks.length ? checks.filter((n) => Object.hasOwn(c.checks, n)) : requiredChecks(c, []));
    const unknown = checks.filter((n) => !Object.hasOwn(config.checks, n) && !Object.hasOwn(baseConfig.checks, n));
    if (unknown.length) mustBeDefined(config, unknown);
    const baseNames = required(baseConfig);
    const names = [...new Set([...baseNames, ...required(config)])];
    if (!names.length) throw new Error("no checks to run: define them in test-gate.config.json (stopGate.checks, or every check when that is not set)");

    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const reviewable = [];
    /** @type {Record<string, any>} */
    const baseDefs = {};
    for (const n of baseNames) {
      try {
        baseDefs[n] = checkDefinition(baseConfig, n, baseRoot);
      } catch {
        // the base required a check it did not define: nothing to compare with
      }
    }
    /** @type {any[]} */
    const results = [];
    for (const n of names) {
      if (!Object.hasOwn(config.checks, n)) {
        reviewable.push(`check ${n} was removed`);
        continue;
      }
      if (baseDefs[n]) {
        const now = checkDefinition(config, n, root);
        if (JSON.stringify(now) !== JSON.stringify(baseDefs[n])) reviewable.push(`check ${n} was rewritten: was ${JSON.stringify({ cmd: baseDefs[n].cmd, scripts: baseDefs[n].scripts })}, now ${JSON.stringify({ cmd: now.cmd, scripts: now.scripts })}`);
      }
      const r = await runCheck({ root, config, check: resolveCheck(config, [n]), force: true });
      results.push(short(r));
      if (!r.ok) problems.push(`check ${n} failed: ${r.reason}`);
      else if (r.treeChanged) problems.push(`check ${n} changed the files it was testing`);
    }

    const commands = commandsOf(baseDefs);
    reviewable.push(...weakenings(snapshot(baseRoot, commands, baseConfig.stopGate?.watch), snapshot(root, commands, baseConfig.stopGate?.watch), "on the base"));

    /** @type {any[] | null} */
    let oldTests = null;
    const named = new Set(namedFiles(baseRoot, commands).map((f) => prefix + f));
    const asset = (/** @type {string} */ f) => isTestAsset(f) || named.has(f);
    const touched = list(top, ["diff", "--name-only", "--no-renames", "--diff-filter=MD", "-z", mergeBase, "--", "."]).filter((f) => f.startsWith(prefix) && asset(f));
    if (touched.length && Object.keys(baseDefs).length) {
      // the new code with the old tests: today's tree, its test files replaced by those of the base
      const mixed = path.join(scratch, "mixed");
      fs.mkdirSync(mixed);
      for (const f of list(top, ["ls-files", "-co", "--exclude-standard", "-z"])) {
        const abs = path.join(top, f);
        if (!asset(f) && fs.existsSync(abs) && fs.lstatSync(abs).isFile()) copy(abs, path.join(mixed, f));
      }
      for (const f of list(top, ["ls-tree", "-r", "--name-only", "-z", mergeBase])) {
        const abs = path.join(baseTop, f);
        if (asset(f) && fs.existsSync(abs) && fs.lstatSync(abs).isFile()) copy(abs, path.join(mixed, f));
      }
      bringIgnored(top, mixed, links);
      let baseReady = false;
      oldTests = [];
      for (const n of Object.keys(baseDefs)) {
        const check = resolveCheck(baseConfig, [n]);
        const r = await runCheck({ root: path.join(mixed, prefix), config: baseConfig, check, force: true });
        /** @type {any} */
        const entry = short(r);
        if (!r.ok) {
          if (!baseReady) bringIgnored(top, baseTop, links);
          baseReady = true;
          const before = await runCheck({ root: baseRoot, config: baseConfig, check, force: true });
          const known = new Set(before.failures.map((/** @type {any} */ f) => label(f.line)));
          // already red before the change, and nothing new broke
          if (!before.ok && r.failures.every((/** @type {any} */ f) => known.has(label(f.line)))) entry.alreadyFailing = true;
          else reviewable.push(`the tests of the base fail on the new code (check ${n}: ${r.reason}); changed test files: ${touched.slice(0, 10).join(", ")}`);
        }
        oldTests.push(entry);
      }
    }
    if (!allowTestChanges) problems.push(...reviewable);
    return { ok: problems.length === 0, base: mergeBase, problems, accepted: allowTestChanges ? reviewable : [], checks: results, oldTests };
  } finally {
    // the links first: nothing may be deleted through them
    for (const l of links) {
      try {
        fs.unlinkSync(l);
      } catch {
        fs.rmdirSync(l);
      }
    }
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** A failing test's name without its duration or number. @param {string} line */
const label = (line) => line.replace(/\s*\([\d.]+\s*m?s\)/g, "").replace(/^not ok \d+/, "not ok").replace(/^\d+\) /, "").trim();
