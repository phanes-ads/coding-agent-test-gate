// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_FILE, loadConfig, readJson, requiredChecks, resolveCheck } from "./config.mjs";
import { branchBefore, computeTreeHash, exportFolder, headCommit, isAncestor, partOf, repositoryOf } from "./hash.mjs";
import { snapshot } from "./integrity.mjs";
import { failingNow, lastResult } from "./run.mjs";
import { stateDir } from "./seal.mjs";

/**
 * The baseline is a snapshot taken when an agent session starts: the exact tree fingerprint, the checks the Stop gate
 * requires, the definition of each of them and the number of passing tests of the last PASS. With it the gate can tell
 * "the agent changed the code in this session" even after the changes were committed, that a required check was rewritten
 * (a check changed to `true` always passes), that the list of required checks was shortened, and that the number of
 * passing tests dropped (a failing test that was deleted instead of fixed).
 *
 * It is stored OUTSIDE the project (in the user's home, one file per project and session), so that it is not part of
 * the tree the agent edits and a `rm -rf .agent-logs` does not touch it. This guards against honest shortcuts. An agent
 * that deliberately hunts down and deletes files in your home folder needs permission rules, not a hash.
 *
 * @typedef {Object} Baseline
 * @property {string} treeHash
 * @property {string} at
 * @property {string} source
 * @property {string|null} [repo]              the repository, shared by its worktrees
 * @property {Record<string, string>} [parts]   check name -> fingerprint of its part of the project (checks with `files`)
 * @property {string[]} checks                 checks required when the session started
 * @property {Record<string, any>} defs        check name -> its definition when the session started
 * @property {boolean} [strict]                the project asked for strict mode
 * @property {boolean} [late]                  recorded by a later prompt because the session had none: earlier changes are not covered
 * @property {import("./integrity.mjs").Snapshot} [integrity]  assertions, skip markers and test configuration
 * @property {boolean} [watched]               every tool call since this moment that may write is noted, see work.mjs
 * @property {string[]} [watch]                 stopGate.watch when the session started
 * @property {Record<string, number>} counts   check name -> passing tests, when the state at the start had a PASS
 * @property {string|null} [head]              the commit at the start
 * @property {Record<string, number>} [earlier] check name -> passing tests of the last PASS, when it was an earlier state of the same branch
 * @property {Record<string, Red>} [red]       check name -> what failed on the state at the start, when that is known
 *
 * @typedef {{failing: string[], ok: number, fail: number, exitCode: number|null}} Red
 */

/** The source of a baseline for a worktree that is older than the session: it can hold changes of the user that no commit shows. */
export const OLDER_WORKTREE = "older worktree";

const MAX_AGE_MS = 14 * 24 * 3600 * 1000;

export { stateDir };

/** @param {string} root @param {string | undefined} sessionId */
export function baselinePath(root, sessionId) {
  // one project, one key: the same folder can be named through a link (macOS: /var is /private/var) or in another case
  let real = path.resolve(root);
  try {
    real = fs.realpathSync.native(real);
  } catch {
    // not there: the name is all we have
  }
  const key = crypto.createHash("sha256").update(real).digest("hex").slice(0, 16);
  const sid = String(sessionId || "default").replace(/[^\w.-]/g, "_").slice(0, 80);
  return path.join(stateDir(), "baselines", `${key}-${sid}.json`);
}

/**
 * @param {string} root
 * @param {string} [sessionId]
 * @returns {Baseline | null}
 */
export function readBaseline(root, sessionId) {
  try {
    const b = JSON.parse(fs.readFileSync(baselinePath(root, sessionId), "utf8"));
    return b && typeof b.treeHash === "string" ? b : null;
  } catch {
    return null;
  }
}

/**
 * When a session began to work on this repository: the oldest baseline it has in one of its worktrees. A worktree the agent
 * entered later has no baseline of its own; a commit made there after this moment was made during the session.
 * @param {string} root @param {string | undefined} sessionId @returns {number | null} milliseconds
 */
export function sessionStart(root, sessionId) {
  const repo = sessionId ? repositoryOf(root) : null;
  if (!repo) return null;
  const own = baselinePath(root, sessionId);
  const end = path.basename(own).slice(16); // behind the key of the project
  let first = null;
  for (const f of list(path.dirname(own))) {
    if (!f.endsWith(end) || f.length !== path.basename(own).length) continue;
    try {
      const b = JSON.parse(fs.readFileSync(path.join(path.dirname(own), f), "utf8"));
      const at = Date.parse(b.at);
      if (b.repo === repo && Number.isFinite(at) && (first === null || at < first)) first = at;
    } catch {
      // unreadable: it says nothing
    }
  }
  return first;
}

/** @param {string} dir @returns {string[]} */
function list(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** @param {string} root @param {string | undefined} sessionId */
const installedPath = (root, sessionId) => baselinePath(root, sessionId).replace(/\.json$/, ".installed.json");

/** The hooks of a settings file leave this when they run: proof for the plugin that they really do. @param {string} root @param {string | undefined} sessionId */
export function markInstalled(root, sessionId) {
  try {
    fs.mkdirSync(path.join(stateDir(), "baselines"), { recursive: true });
    fs.writeFileSync(installedPath(root, sessionId), JSON.stringify({ at: new Date().toISOString() }));
  } catch {
    // without the mark both judge, which is safe
  }
}

/** @param {string} root @param {string | undefined} sessionId */
export const isInstalled = (root, sessionId) => fs.existsSync(installedPath(root, sessionId));

/**
 * `npm test` is only a name: what it runs is written in package.json. For a command that starts a package.json script
 * (npm/pnpm/yarn/bun, `run` optional) this returns that script and its pre/post hooks, so that rewriting the script
 * is as visible as rewriting the command. Scripts that call other scripts are followed. Other commands return null; the
 * configuration files of pytest, Jest, Vitest, make and others are compared by integrity.mjs.
 * @param {string} root @param {string} cmd
 * @returns {Record<string, string>|null}
 */
export function packageScripts(root, cmd) {
  /** @type {Map<string, Record<string, any>>} */
  const files = new Map();
  /** @param {string} dir */
  const scriptsOf = (dir) => {
    if (!files.has(dir)) {
      try {
        files.set(dir, readJson(path.join(root, dir, "package.json")).scripts || {});
      } catch {
        return null;
      }
    }
    return files.get(dir);
  };
  const queue = scriptCalls(cmd, "");
  /** @type {Record<string, string>} */
  const out = {};
  for (let call = queue.shift(); call; call = queue.shift()) {
    const { dir, name } = call;
    const scripts = scriptsOf(dir);
    if (!scripts) continue;
    for (const k of [`pre${name}`, name, `post${name}`]) {
      const key = dir ? `${dir}/package.json ${k}` : k;
      if (typeof scripts[k] !== "string" || !Object.hasOwn(scripts, k) || Object.hasOwn(out, key)) continue;
      out[key] = scripts[k];
      queue.push(...scriptCalls(scripts[k], dir));
    }
  }
  return files.size ? out : null;
}

/** Options of npm, pnpm, yarn and bun that take the next word: the first group names the folder of the package.json. */
const FOLDER_OPTION = /^(--prefix|-C|--cwd|--dir)(?:=(.*))?$/;
const VALUE_OPTION = /^(--workspace|--filter|-F|--loglevel)$/;

/**
 * The package.json scripts a command starts, and the folder each belongs to: `npm run -s test`, `npm --prefix web test`,
 * `cd web && npm test`.
 * @param {string} cmd @param {string} from folder the command starts in, relative to the project
 * @returns {{dir: string, name: string}[]}
 */
function scriptCalls(cmd, from) {
  const calls = [];
  let here = from;
  const join = (/** @type {string} */ dir, /** @type {string} */ to) => path.posix.join(dir, to.replace(/\\/g, "/")).replace(/^\.$|\/$/, "");
  for (const part of cmd.split(/&&|[;|&()\n]/)) {
    const words = part.replace(/["']/g, " ").split(/\s+/).filter(Boolean);
    if (words[0] === "cd" && words.length > 1) here = join(here, words[words[1] === "/d" ? 2 : 1] ?? "");
    for (let i = 0; i < words.length; i++) {
      if (!/^(npm|pnpm|yarn|bun)$/.test(words[i])) continue;
      const npm = words[i] === "npm";
      let dir = here;
      for (i++; i < words.length; i++) {
        const folder = words[i].match(FOLDER_OPTION);
        if (folder) dir = join(here, folder[2] ?? words[++i] ?? "");
        else if (VALUE_OPTION.test(words[i]) || (npm && words[i] === "-w")) i++;
        else if (!words[i].startsWith("-") && !/^run(-script)?$/.test(words[i])) {
          calls.push({ dir, name: npm && /^(t|tst)$/.test(words[i]) ? "test" : words[i] });
          break;
        }
      }
    }
  }
  return calls;
}

/**
 * Definition of a check as the gate compares it: everything that decides what a pass means, including the
 * global patterns and format a check falls back to.
 * @param {import("./config.mjs").Config} config
 * @param {string} name
 */
export function checkDefinition(config, name, root) {
  const c = resolveCheck(config, [name]);
  return {
    scripts: root ? packageScripts(root, c.cmd) : null,
    cmd: c.cmd,
    expectSummary: c.expectSummary ?? null,
    okLine: c.okLine ?? config.okLine ?? null,
    failLine: c.failLine ?? config.failLine ?? null,
    format: c.format ?? config.format ?? null,
    allowNoTests: c.allowNoTests ?? config.allowNoTests ?? null,
    // an ignored file can be edited without a new run, so this belongs to what a pass means
    ...(config.ignoreFiles?.length ? { ignoreFiles: config.ignoreFiles } : {}),
    ...(partOf(config, c) ? { files: partOf(config, c) } : {}),
  };
}

/** What is different between two definitions of a check, in words. @param {any} was @param {any} now @returns {string} */
export function definitionChange(was, now) {
  const say = (/** @type {any} */ v) => JSON.stringify(v ?? null);
  const out = [];
  if (was.cmd !== now?.cmd) out.push(`was ${say(was.cmd)}, now ${say(now?.cmd)}`);
  const scripts = [...new Set([...Object.keys(was.scripts ?? {}), ...Object.keys(now?.scripts ?? {})])];
  for (const k of scripts) if (now && was.scripts?.[k] !== now.scripts?.[k]) out.push(`script "${k}" in package.json was ${say(was.scripts?.[k])}, now ${say(now.scripts?.[k])}`);
  for (const k of ["expectSummary", "okLine", "failLine", "format", "allowNoTests", "ignoreFiles", "files"]) if (now && say(was[k]) !== say(now[k])) out.push(`${k} was ${say(was[k])}, now ${say(now[k])}`);
  return out.join("; ") || `was ${say(was.cmd)}, now ${say(now?.cmd)}`;
}

/** The sessions that have a baseline in this folder, as their ids are written in file names. @param {string} root @returns {string[]} */
export function sessionsIn(root) {
  const own = baselinePath(root, "x");
  const key = path.basename(own).slice(0, 17);
  return list(path.dirname(own)).filter((f) => f.startsWith(key) && f.endsWith(".json") && !/\.(block|installed)\.json$/.test(f)).map((f) => f.slice(17, -5));
}

/** The last session the hooks saw in this project. @param {string} root @returns {{at: string, plugin: boolean} | null} */
export function lastSession(root) {
  const own = baselinePath(root, "x");
  const key = path.basename(own).slice(0, 17);
  let last = null;
  for (const f of list(path.dirname(own))) {
    if (!f.startsWith(key) || /\.(block|installed)\.json$/.test(f)) continue;
    try {
      const { at } = JSON.parse(fs.readFileSync(path.join(path.dirname(own), f), "utf8"));
      if (typeof at === "string" && (!last || at > last.at)) last = { at, plugin: f.endsWith(".plugin.json") };
    } catch {
      // unreadable: it says nothing
    }
  }
  return last;
}

/** The commands behind these definitions, package.json scripts included. @param {Record<string, any>} defs @returns {string[]} */
export const commandsOf = (defs) => Object.values(defs).flatMap((d) => [d.cmd, ...Object.values(d.scripts || {})]);

/** Removes baselines of sessions that ended long ago. Never throws. @param {string} dir */
function prune(dir) {
  try {
    const now = Date.now();
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (now - fs.statSync(p).mtimeMs > MAX_AGE_MS) fs.rmSync(p, { force: true });
    }
  } catch {
    // housekeeping only
  }
}

/**
 * A baseline for a worktree that the session entered after it began: the state its branch had before the session, taken
 * from git. Without it a pass would be all the gate can ask for there, and a changed test or check would go unnoticed.
 * A branch that already differed from the main checkout is compared with itself. Never throws: without git history the
 * worktree is judged without a baseline.
 * @param {string} root @param {string | undefined} sessionId @param {string[]} checks named in the hook
 */
export function adoptBaseline(root, sessionId, checks) {
  const own = readBaseline(root, sessionId);
  if (own && own.late !== true) return;
  let scratch;
  try {
    const began = sessionStart(root, sessionId);
    const before = began === null ? null : branchBefore(root, began, loadConfig(root));
    if (began === null || !before) return;
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-base-")));
    const to = path.join(scratch, "tree");
    fs.mkdirSync(to);
    const old = exportFolder(root, before.commit, to, scratch, began);
    if (!fs.existsSync(path.join(old, CONFIG_FILE))) return;
    const config = loadConfig(old);
    const names = requiredChecks(config, checks).filter((n) => Object.hasOwn(config.checks, n));
    if (names.length) recordBaseline({ root, config, checks: names, sessionId, source: before.older ? OLDER_WORKTREE : "worktree", from: old, treeHash: before.untouched ? undefined : `after ${before.commit}`, head: before.commit });
  } catch {
    // no usable history
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * `from`: the folder to read tests and definitions from, when that is not the project as it is now; `treeHash`: its state.
 * @param {{root: string, config: import("./config.mjs").Config, checks: string[], sessionId?: string, source?: string, keepExisting?: boolean, late?: boolean, watched?: boolean, from?: string, treeHash?: string, head?: string}} args
 * @returns {{written: boolean, file: string}}
 */
export function recordBaseline({ root, config, checks, sessionId, source = "startup", keepExisting = false, late = false, watched = false, from = root, treeHash, head }) {
  const file = baselinePath(root, sessionId);
  if (keepExisting && readBaseline(root, sessionId)) return { written: false, file };
  /** @type {Record<string, any>} */
  const defs = {};
  /** @type {Record<string, number>} */
  const counts = {};
  /** @type {Record<string, number>} */
  const earlier = {};
  /** @type {Record<string, Red>} */
  const red = {};
  const start = head ?? headCommit(root);
  const whole = treeHash ?? computeTreeHash(root, config);
  /** @type {Record<string, string>} */
  const parts = {};
  for (const name of checks) {
    try {
      const part = partOf(config, resolveCheck(config, [name]));
      // a state that is not on disk any more: only the whole of it is known
      const tree = part && treeHash === undefined ? (parts[name] = computeTreeHash(root, config, undefined, part)) : whole;
      defs[name] = checkDefinition(config, name, from);
      const prev = lastResult({ root: from, config, check: resolveCheck(config, [name]) });
      // a pass of other code (another branch, an older state) says nothing about how many tests there are here
      if (prev?.ok === true && Number.isFinite(prev.counts?.ok)) {
        if (prev.treeHash === tree) counts[name] = prev.counts.ok;
        else if (prev.head && start && isAncestor(root, prev.head, start)) earlier[name] = prev.counts.ok;
      }
      // recorded in the middle of a session (a late prompt, a resumed session without a baseline): the failures can be its own
      const failed = from === root && !late && !keepExisting ? failingNow({ root, config, check: resolveCheck(config, [name]), treeHash: tree }) : null;
      if (failed) red[name] = failed;
    } catch {
      // a check that cannot be read now is simply not guarded against rewriting
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  prune(path.dirname(file));
  /** @type {Baseline} */
  const b = { treeHash: whole, ...(Object.keys(parts).length ? { parts } : {}), at: new Date().toISOString(), source, repo: repositoryOf(root), checks: [...checks], defs, counts, earlier, head: start, red, ...(late ? { late } : {}), ...(watched && !late && !keepExisting ? { watched } : {}), watch: config.stopGate?.watch ?? [], ...(from !== root && config.stopGate?.strict === true ? { strict: true } : {}) };
  if (config.stopGate?.assertions !== false) b.integrity = snapshot(from, commandsOf(defs), config.stopGate?.watch);
  fs.writeFileSync(file, JSON.stringify(b, null, 1));
  return { written: true, file };
}

/** @param {string} root @param {string | undefined} sessionId */
function blockPath(root, sessionId) {
  return baselinePath(root, sessionId).replace(/\.json$/, ".block.json");
}

/**
 * The signature (kinds + check names) of the last block of this session, or null.
 * The Stop gate yields only when it would block for exactly the same reason again.
 * @param {string} root @param {string | undefined} sessionId
 * @returns {string | null}
 */
export function readLastBlock(root, sessionId) {
  try {
    const b = JSON.parse(fs.readFileSync(blockPath(root, sessionId), "utf8"));
    return typeof b.signature === "string" ? b.signature : null;
  } catch {
    return null;
  }
}

/**
 * What this session was already told about weakened tests (a digest of each finding).
 * @param {string} root @param {string | undefined} sessionId
 * @returns {string[]}
 */
export function readTold(root, sessionId) {
  try {
    const { told } = JSON.parse(fs.readFileSync(blockPath(root, sessionId), "utf8"));
    return Array.isArray(told) ? told : [];
  } catch {
    return [];
  }
}

/**
 * Findings the gate already let go of in this session: it does not block for exactly the same one again.
 * @param {string} root @param {string | undefined} sessionId
 * @returns {string[]}
 */
export function readSeen(root, sessionId) {
  try {
    const { seen } = JSON.parse(fs.readFileSync(blockPath(root, sessionId), "utf8"));
    return Array.isArray(seen) ? seen : [];
  } catch {
    return [];
  }
}

/**
 * @param {string} root @param {string | undefined} sessionId @param {string | null} signature  null clears it
 * @param {string[]} [told]  digests of the weakened tests the agent was told about; they outlive the signature
 * @param {string[]} [seen]  findings the gate let go of
 */
export function writeLastBlock(root, sessionId, signature, told = [], seen = []) {
  const file = blockPath(root, sessionId);
  try {
    if (signature === null && !told.length && !seen.length) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ signature, told, seen: seen.slice(-50), at: new Date().toISOString() }));
  } catch {
    // never fail the hook because of bookkeeping
  }
}
