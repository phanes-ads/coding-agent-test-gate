// @ts-check
import fs from "node:fs";
import path from "node:path";

export const CONFIG_FILE = "agent-verify.config.json";

/**
 * @typedef {Object} Check
 * @property {string} cmd                 Shell command to run.
 * @property {number} [timeoutMs]         Per-check time limit.
 * @property {string} [expectSummary]     Regex. When set, a run that exits 0 but prints NO line matching it is a FAILURE
 *                                        (a crashed or cut-off script must never pass).
 * @property {string} [okLine]            Regex for a passing line (overrides the global one).
 * @property {string} [failLine]          Regex for a failing line (overrides the global one).
 * @property {string} [format]            "auto" (default), "node-test", "tap", "unittest" or "lines" (line patterns only).
 * @property {boolean} [allowNoTests]     A recognised test tool that reports 0 tests is a failure unless this is true.
 */

/**
 * @typedef {Object} Config
 * @property {string} logsDir
 * @property {number} timeoutMs
 * @property {number} contextLines        Lines kept after every failing line.
 * @property {number} tailLines           Tail kept when a run fails without any failing line.
 * @property {string} okLine
 * @property {string} failLine
 * @property {string} format
 * @property {boolean} allowNoTests
 * @property {{checks?: string[], strict?: boolean}} [stopGate]  Checks the Stop hook requires a valid PASS for.
 * @property {string[]} hashFiles        Lock files folded into the tree hash when they exist.
 * @property {Record<string, Check>} checks
 */

/** @type {Readonly<Config>} */
export const DEFAULTS = Object.freeze({
  logsDir: ".agent-logs",
  timeoutMs: 10 * 60 * 1000,
  contextLines: 30,
  tailLines: 80,
  okLine: "^(OK|PASS)\\b",
  failLine: "^(FAIL|FAILED)\\b",
  format: "auto",
  allowNoTests: false,
  hashFiles: [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "Cargo.lock",
    "go.sum",
    "poetry.lock",
    "uv.lock",
    "Gemfile.lock",
    "composer.lock",
  ],
  checks: {},
});

/**
 * Reads `agent-verify.config.json` from `root` (optional file) and merges it over the defaults.
 * @param {string} root
 * @returns {Config}
 */
export function loadConfig(root) {
  const file = path.join(root, CONFIG_FILE);
  let user = {};
  if (fs.existsSync(file)) {
    try {
      user = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw new Error(`${CONFIG_FILE} is not valid JSON: ${/** @type {Error} */ (e).message}`);
    }
  }
  return { ...DEFAULTS, ...user, checks: { ...(user.checks || {}) } };
}

/**
 * One positional argument that names a configured check runs that check; anything else is a raw shell command.
 * @param {Config} config
 * @param {string[]} positional
 * @returns {Check & {name: string}}
 */
export function resolveCheck(config, positional) {
  if (positional.length === 1 && Object.hasOwn(config.checks, positional[0])) {
    const name = positional[0];
    const c = config.checks[name];
    if (!c || typeof c.cmd !== "string" || !c.cmd.trim()) {
      throw new Error(`check "${name}" in ${CONFIG_FILE} has no "cmd"`);
    }
    return { name, ...c };
  }
  const cmd = positional.join(" ");
  return { name: cmd.replace(/[^\w:.-]+/g, "_").slice(0, 60), cmd };
}
