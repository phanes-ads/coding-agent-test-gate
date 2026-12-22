// @ts-check
import fs from "node:fs";
import path from "node:path";
import { resolveCheck } from "./config.mjs";
import { computeTreeHash } from "./hash.mjs";

/**
 * The baseline is a snapshot taken when an agent session starts: the exact tree fingerprint and the definition of
 * every check the Stop gate requires. With it the gate can tell "the agent changed the code in this session" even
 * after the changes were committed (a clean tree proves nothing), and can tell that a required check was rewritten
 * (a check changed to `true` always passes).
 *
 * It lives in the logs directory, outside the tree hash. It is a guard against honest shortcuts, not against an
 * agent that deliberately deletes files: that needs permission rules, not a hash.
 *
 * @typedef {Object} Baseline
 * @property {string} treeHash
 * @property {string} at
 * @property {string} source
 * @property {Record<string, any>} defs   check name -> its definition when the session started
 */

/** @param {string} root @param {import("./config.mjs").Config} config */
export function baselinePath(root, config) {
  return path.join(path.resolve(root, config.logsDir), "baseline.json");
}

/**
 * @param {string} root
 * @param {import("./config.mjs").Config} config
 * @returns {Baseline | null}
 */
export function readBaseline(root, config) {
  try {
    const b = JSON.parse(fs.readFileSync(baselinePath(root, config), "utf8"));
    return b && typeof b.treeHash === "string" ? b : null;
  } catch {
    return null;
  }
}

/**
 * Definition of a check as the gate compares it: everything that decides what a pass means.
 * @param {import("./config.mjs").Config} config
 * @param {string} name
 */
export function checkDefinition(config, name) {
  const c = resolveCheck(config, [name]);
  return { cmd: c.cmd, expectSummary: c.expectSummary ?? null, okLine: c.okLine ?? null, failLine: c.failLine ?? null, format: c.format ?? null };
}

/**
 * @param {{root: string, config: import("./config.mjs").Config, checks: string[], source?: string, keepExisting?: boolean}} args
 * @returns {{written: boolean, file: string}}
 */
export function recordBaseline({ root, config, checks, source = "startup", keepExisting = false }) {
  const file = baselinePath(root, config);
  if (keepExisting && readBaseline(root, config)) return { written: false, file };
  /** @type {Record<string, any>} */
  const defs = {};
  for (const name of checks) {
    try {
      defs[name] = checkDefinition(config, name);
    } catch {
      // a check that cannot be read now is simply not guarded against rewriting
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  /** @type {Baseline} */
  const b = { treeHash: computeTreeHash(root, config), at: new Date().toISOString(), source, defs };
  fs.writeFileSync(file, JSON.stringify(b, null, 1));
  return { written: true, file };
}
