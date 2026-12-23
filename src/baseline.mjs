// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveCheck } from "./config.mjs";
import { computeTreeHash } from "./hash.mjs";
import { snapshot } from "./integrity.mjs";
import { lastResult } from "./run.mjs";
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
 * @property {string[]} checks                 checks required when the session started
 * @property {Record<string, any>} defs        check name -> its definition when the session started
 * @property {boolean} [late]                  recorded by a later prompt because the session had none: earlier changes are not covered
 * @property {import("./integrity.mjs").Snapshot} [integrity]  assertions, skip markers and test configuration
 * @property {string[]} [watch]                 stopGate.watch when the session started
 * @property {Record<string, number>} counts   check name -> passing tests of its last PASS before the session
 */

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
 * `npm test` is only a name: what it runs is written in package.json. For a command that starts a package.json script
 * (npm/pnpm/yarn/bun, `run` optional) this returns that script and its pre/post hooks, so that rewriting the script
 * is as visible as rewriting the command. Scripts that call other scripts are followed. Other commands return null; the
 * configuration files of pytest, Jest, Vitest, make and others are compared by integrity.mjs.
 * @param {string} root @param {string} cmd
 * @returns {Record<string, string>|null}
 */
export function packageScripts(root, cmd) {
  const called = (/** @type {string} */ c) => [...c.matchAll(/(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)].map((m) => m[1]);
  const queue = called(cmd);
  if (!queue.length) return null;
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts || {};
    /** @type {Record<string, string>} */
    const out = {};
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      for (const k of [`pre${name}`, name, `post${name}`]) {
        if (typeof scripts[k] !== "string" || !Object.hasOwn(scripts, k) || Object.hasOwn(out, k)) continue;
        out[k] = scripts[k];
        queue.push(...called(scripts[k]));
      }
    }
    return out;
  } catch {
    return null;
  }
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
  };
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
 * @param {{root: string, config: import("./config.mjs").Config, checks: string[], sessionId?: string, source?: string, keepExisting?: boolean, late?: boolean}} args
 * @returns {{written: boolean, file: string}}
 */
export function recordBaseline({ root, config, checks, sessionId, source = "startup", keepExisting = false, late = false }) {
  const file = baselinePath(root, sessionId);
  if (keepExisting && readBaseline(root, sessionId)) return { written: false, file };
  /** @type {Record<string, any>} */
  const defs = {};
  /** @type {Record<string, number>} */
  const counts = {};
  for (const name of checks) {
    try {
      defs[name] = checkDefinition(config, name, root);
      const prev = lastResult({ root, config, check: resolveCheck(config, [name]) });
      if (prev?.ok === true && Number.isFinite(prev.counts?.ok)) counts[name] = prev.counts.ok;
    } catch {
      // a check that cannot be read now is simply not guarded against rewriting
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  prune(path.dirname(file));
  /** @type {Baseline} */
  const b = { treeHash: computeTreeHash(root, config), at: new Date().toISOString(), source, checks: [...checks], defs, counts, ...(late ? { late } : {}), watch: config.stopGate?.watch ?? [] };
  if (config.stopGate?.assertions !== false) b.integrity = snapshot(root, commandsOf(defs), config.stopGate?.watch);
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
 * What this session was already told about weakened tests (a digest of the findings), or null.
 * @param {string} root @param {string | undefined} sessionId
 * @returns {string | null}
 */
export function readTold(root, sessionId) {
  try {
    return JSON.parse(fs.readFileSync(blockPath(root, sessionId), "utf8")).told ?? null;
  } catch {
    return null;
  }
}

/**
 * @param {string} root @param {string | undefined} sessionId @param {string | null} signature  null clears it
 * @param {string | null} [told]  digest of the weakened tests the agent was told about; it outlives the signature
 */
export function writeLastBlock(root, sessionId, signature, told = null) {
  const file = blockPath(root, sessionId);
  try {
    if (signature === null && told === null) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ signature, told, at: new Date().toISOString() }));
  } catch {
    // never fail the hook because of bookkeeping
  }
}
