// @ts-check
import fs from "node:fs";
import path from "node:path";
import { FORMATS } from "./formats.mjs";

export const CONFIG_FILE = "test-gate.config.json";

/** A JSON file, also one with a byte order mark (Windows PowerShell 5.1 writes one). @param {string} file @returns {any} */
export const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\ufeff/, ""));

/**
 * @typedef {Object} Check
 * @property {string} cmd                 Shell command to run.
 * @property {number} [timeoutMs]         Per-check time limit.
 * @property {string} [expectSummary]     Regex. When set, a run that exits 0 but prints NO line matching it is a FAILURE
 *                                        (a crashed or cut-off script must never pass).
 * @property {string} [okLine]            Regex for a passing line (overrides the global one).
 * @property {string} [failLine]          Regex for a failing line (overrides the global one).
 * @property {string} [format]            "auto" (default), "node-test", "tap", "unittest", "pytest", "jest", "vitest", "mocha", "go", "cargo" or "lines" (line patterns only).
 * @property {string[]} [files]            The part of the project this check judges. A change of a file that only another required
 *                                        check names does not call for it.
 * @property {boolean} [allowNoTests]     A recognised test tool that reports 0 tests is a failure unless this is true.
 */

/**
 * @typedef {Object} Config
 * @property {string} logsDir
 * @property {number} timeoutMs
 * @property {number} contextLines        Lines kept after every failing line.
 * @property {number} reportLimitBytes    Size of the printed report; what does not fit stays in the log. 0 = no limit.
 * @property {number} tailLines           Tail kept when a run fails without any failing line.
 * @property {string} okLine
 * @property {string} failLine
 * @property {string} format
 * @property {boolean} allowNoTests
 * @property {boolean | "strict"} redact  Hide secrets (env values that are named like secrets or look random, known token shapes) in logs and reports; "strict" also hides unknown random-looking strings.
 * @property {number} outputLimitBytes   Output kept in memory for the analysis; the middle of a bigger output is dropped (the log keeps it).
 * @property {string[]} [redactPatterns]  Extra regexes; every match is hidden in logs and reports.
 * @property {{checks?: string[], strict?: boolean, assertions?: boolean, run?: boolean, watch?: string[]}} [stopGate]  Checks the Stop hook requires a valid PASS for.
 *   `assertions: false` switches off the comparison of assertions, skip markers and test configuration with the session start.
 * @property {string[]} hashFiles        Files and folders folded into the tree hash when they exist, even when git ignores them.
 * @property {string[]} [ignoreFiles]    Files that no check depends on (`*.md`, `docs/**`): editing them does not call for a new run.
 * @property {string[]} hashEnv          Environment variables folded into the tree hash (only a hash of the value is stored).
 * @property {Record<string, Check>} checks
 * @property {ApprovalRules} [approval]     Who may accept changed tests in CI; read from the base, never from the branch.
 */

/**
 * @typedef {object} ApprovalRules
 * @property {string[]} people              GitHub logins.
 * @property {boolean} [allowAuthorComment] Weaker: a listed author may confirm with a review comment.
 * @property {string} [checkName]           The name of the check on GitHub, when it is not the id of the job.
 */

/** @type {Readonly<Config>} */
export const DEFAULTS = Object.freeze({
  logsDir: ".agent-logs",
  timeoutMs: 10 * 60 * 1000,
  contextLines: 30,
  reportLimitBytes: 12000,
  tailLines: 80,
  okLine: "^\\s*((OK|PASS|PASSED)\\b|[✓✔✅])",
  failLine: "^\\s*((FAIL|FAILED)\\b(?!\\s*[:=]?\\s*0\\b)|[✗✘✖❌](?!\\s*\\d+ problems? \\(0 errors))",
  format: "auto",
  allowNoTests: false,
  redact: true,
  redactPatterns: [],
  outputLimitBytes: 64 * 1024 * 1024,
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
    ".env",
    ".env.local",
    ".env.test",
    ".env.test.local",
  ],
  hashEnv: [],
  ignoreFiles: [],
  checks: {},
});

const FORMAT_NAMES = ["auto", ...Object.keys(FORMATS), "lines"];
const TOP_KEYS = new Set([...Object.keys(DEFAULTS), "stopGate", "approval"]);
const APPROVAL_KEYS = new Set(["people", "allowAuthorComment", "checkName"]);
const CHECK_KEYS = new Set(["cmd", "timeoutMs", "expectSummary", "okLine", "failLine", "format", "allowNoTests", "files"]);
const STOPGATE_KEYS = new Set(["checks", "strict", "assertions", "run", "watch"]);

/** @param {unknown} v */
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Checks the shape of a parsed config and returns the problems (empty = fine). A typo such as "expectSumary" must be an
 * error: silently ignoring it would switch a safeguard off and let a crashed script pass.
 * @param {any} user
 * @returns {string[]}
 */
export function validateConfig(user) {
  /** @type {string[]} */
  const errs = [];
  if (!isObject(user)) return [`${CONFIG_FILE} must contain a JSON object`];
  /** @param {string} where @param {any} o @param {Set<string>} known */
  const unknown = (where, o, known) => {
    for (const k of Object.keys(o)) if (!known.has(k) && !k.startsWith("$") && !k.startsWith("_")) errs.push(`${where}: unknown key "${k}" (known: ${[...known].join(", ")})`);
  };
  /** @param {string} where @param {any} v @param {number} min */
  const int = (where, v, min) => {
    if (v !== undefined && !(Number.isInteger(v) && v >= min)) errs.push(`${where} must be an integer >= ${min}`);
  };
  /** @param {string} where @param {any} v */
  const bool = (where, v) => {
    if (v !== undefined && typeof v !== "boolean") errs.push(`${where} must be true or false`);
  };
  /** @param {string} where @param {any} v */
  const regex = (where, v) => {
    if (v === undefined) return;
    if (typeof v !== "string") return void errs.push(`${where} must be a string (a regular expression)`);
    try {
      new RegExp(v);
    } catch (e) {
      errs.push(`${where} is not a valid regular expression: ${/** @type {Error} */ (e).message}`);
    }
  };
  /** @param {string} where @param {any} v */
  const format = (where, v) => {
    if (v !== undefined && !FORMAT_NAMES.includes(v)) errs.push(`${where} must be one of ${FORMAT_NAMES.join(", ")}`);
  };

  unknown(CONFIG_FILE, user, TOP_KEYS);
  if (user.logsDir !== undefined && (typeof user.logsDir !== "string" || !user.logsDir.trim())) errs.push("logsDir must be a non-empty string");
  int("timeoutMs", user.timeoutMs, 1);
  int("contextLines", user.contextLines, 0);
  int("reportLimitBytes", user.reportLimitBytes, 0);
  int("tailLines", user.tailLines, 0);
  int("outputLimitBytes", user.outputLimitBytes, 1024);
  regex("okLine", user.okLine);
  regex("failLine", user.failLine);
  format("format", user.format);
  bool("allowNoTests", user.allowNoTests);
  if (user.redact !== "strict") bool("redact", user.redact);
  if (user.redactPatterns !== undefined) {
    if (!Array.isArray(user.redactPatterns) || !user.redactPatterns.every((/** @type {any} */ r) => typeof r === "string" && r)) errs.push("redactPatterns must be an array of regexes");
    else
      for (const r of user.redactPatterns) {
        try {
          new RegExp(r, "g");
        } catch (e) {
          errs.push(`redactPatterns: ${/** @type {Error} */ (e).message}`);
        }
      }
  }
  if (user.hashFiles !== undefined && !(Array.isArray(user.hashFiles) && user.hashFiles.every((/** @type {any} */ f) => typeof f === "string"))) errs.push("hashFiles must be an array of file names");
  if (user.ignoreFiles !== undefined && !(Array.isArray(user.ignoreFiles) && user.ignoreFiles.every((/** @type {any} */ f) => typeof f === "string" && f.trim() && !f.startsWith("!")))) errs.push("ignoreFiles must be an array of file patterns (without !)");
  if (user.hashEnv !== undefined && !(Array.isArray(user.hashEnv) && user.hashEnv.every((/** @type {any} */ f) => typeof f === "string"))) errs.push("hashEnv must be an array of variable names");
  if (user.stopGate !== undefined) {
    if (!isObject(user.stopGate)) errs.push("stopGate must be an object");
    else {
      unknown("stopGate", user.stopGate, STOPGATE_KEYS);
      if (user.stopGate.checks !== undefined && !(Array.isArray(user.stopGate.checks) && user.stopGate.checks.every((/** @type {any} */ c) => typeof c === "string"))) errs.push("stopGate.checks must be an array of check names");
      bool("stopGate.strict", user.stopGate.strict);
      bool("stopGate.assertions", user.stopGate.assertions);
      bool("stopGate.run", user.stopGate.run);
      if (user.stopGate.watch !== undefined && !(Array.isArray(user.stopGate.watch) && user.stopGate.watch.every((/** @type {any} */ w) => typeof w === "string"))) errs.push("stopGate.watch must be an array of files or folders");
    }
  }
  if (user.approval !== undefined) {
    if (!isObject(user.approval)) errs.push("approval must be an object");
    else {
      unknown("approval", user.approval, APPROVAL_KEYS);
      const { people, checkName } = user.approval;
      if (!Array.isArray(people) || !people.length || !people.every((/** @type {any} */ p) => typeof p === "string" && /^[\w-]+$/.test(p))) errs.push("approval.people must name at least one GitHub login (without @, no teams)");
      bool("approval.allowAuthorComment", user.approval.allowAuthorComment);
      if (checkName !== undefined && (typeof checkName !== "string" || !checkName)) errs.push("approval.checkName must be a non-empty string");
    }
  }
  if (user.checks !== undefined) {
    if (!isObject(user.checks)) errs.push("checks must be an object of named checks");
    else {
      for (const [name, c] of Object.entries(user.checks)) {
        const w = `checks.${name}`;
        if (!isObject(c)) {
          errs.push(`${w} must be an object with a "cmd"`);
          continue;
        }
        unknown(w, c, CHECK_KEYS);
        if (typeof c.cmd !== "string" || !c.cmd.trim()) errs.push(`${w} has no "cmd"`);
        int(`${w}.timeoutMs`, c.timeoutMs, 1);
        regex(`${w}.expectSummary`, c.expectSummary);
        regex(`${w}.okLine`, c.okLine);
        regex(`${w}.failLine`, c.failLine);
        format(`${w}.format`, c.format);
        bool(`${w}.allowNoTests`, c.allowNoTests);
        if (c.files !== undefined && !(Array.isArray(c.files) && c.files.length && c.files.every((/** @type {any} */ f) => typeof f === "string" && f.trim() && !f.startsWith("!")))) errs.push(`${w}.files must be a non-empty array of file patterns (without !)`);
      }
    }
  }
  return errs;
}

/**
 * Reads `test-gate.config.json` from `root` (optional file), validates it and merges it over the defaults.
 * @param {string} root
 * @returns {Config}
 */
export function loadConfig(root) {
  const file = path.join(root, CONFIG_FILE);
  let user = {};
  if (fs.existsSync(file)) {
    try {
      user = readJson(file);
    } catch (e) {
      throw new Error(`${CONFIG_FILE} is not valid JSON: ${/** @type {Error} */ (e).message}`);
    }
    const errs = validateConfig(user);
    if (errs.length) throw new Error(`${CONFIG_FILE} is invalid:\n  - ${errs.join("\n  - ")}`);
  }
  const cfg = { ...DEFAULTS, ...user, checks: { ...(/** @type {any} */ (user).checks || {}) } };
  // the logs folder is excluded from the tree fingerprint: it must not be the project itself or one of its parents
  const logs = path.resolve(root, cfg.logsDir);
  const rel = path.relative(logs, path.resolve(root));
  if (!rel || (!rel.startsWith("..") && !path.isAbsolute(rel))) throw new Error(`logsDir "${cfg.logsDir}" must be a folder inside the project, not the project itself or a parent of it`);
  return cfg;
}

/**
 * The project folder for a working directory: the nearest folder at or above it that has a `test-gate.config.json`,
 * else the folder itself. An agent that ran `cd src` is still working in the same project.
 * @param {string} start
 * @returns {string}
 */
export function findProjectRoot(start) {
  const from = path.resolve(start);
  for (let dir = from; ; ) {
    if (fs.existsSync(path.join(dir, CONFIG_FILE))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return from;
    dir = up;
  }
}

/** Is `here` in a git worktree that lies below `top`? Its `.git` is a file that names the worktree. @param {string} here @param {string} top */
function inWorktree(here, top) {
  for (let dir = here; dir !== top && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const git = path.join(dir, ".git");
    if (fs.existsSync(git)) return fs.statSync(git).isFile() && /[\\/]worktrees[\\/]/.test(fs.readFileSync(git, "utf8"));
  }
  return false;
}

/**
 * The project folder for a hook. Claude Code reports the CURRENT folder of the session as `cwd` (after the agent
 * ran `cd src` it is `src`) and sets CLAUDE_PROJECT_DIR to the project. The latter is used when the reported folder
 * is inside it; the config is then searched upwards from there (a session opened in `src` belongs to the project above).
 * A git worktree inside the project (`.claude/worktrees/x`) is a project of its own.
 * @param {string} cwd @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function hookProjectRoot(cwd, env = process.env) {
  const here = path.resolve(cwd);
  const proj = env.CLAUDE_PROJECT_DIR ? path.resolve(env.CLAUDE_PROJECT_DIR) : "";
  if (proj) {
    const rel = path.relative(proj, here);
    if (!rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(proj)) return findProjectRoot(inWorktree(here, proj) ? here : proj);
  }
  return findProjectRoot(here);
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

/** Refuses names the config does not define; a typo would leave the gate waiting for a check that cannot run. @param {Pick<Config, "checks">} config @param {string[]} names */
export function mustBeDefined(config, names) {
  const defined = Object.keys(config.checks);
  const missing = names.filter((n) => !defined.includes(n));
  if (missing.length) throw new Error(`${missing.map((n) => `check "${n}"`).join(", ")} not defined in ${CONFIG_FILE} (defined: ${defined.join(", ") || "none"})`);
}

/**
 * The checks a gate requires: those it was given, else stopGate.checks, else every check of the config.
 * @param {Config} config @param {string[]} given
 */
export const requiredChecks = (config, given) => (given.length ? given : (config.stopGate?.checks ?? Object.keys(config.checks)));
