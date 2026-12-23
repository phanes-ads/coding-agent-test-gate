// @ts-check
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { analyze } from "./analyze.mjs";
import { computeTreeHash } from "./hash.mjs";
import { withLock } from "./lock.mjs";
import { Capture, readEnvFiles } from "./output.mjs";
import { sign, verify } from "./seal.mjs";

// setTimeout stores its delay in 32 bits; a longer one fires at once, which would turn a generous limit into an instant timeout
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The stored cache. Anything that is not the expected shape (a corrupt file, "null", an array) reads as an empty cache.
 * @param {string} p
 * @returns {any}
 */
function readLast(p) {
  try {
    const v = JSON.parse(fs.readFileSync(p, "utf8"));
    if (v === null || typeof v !== "object" || Array.isArray(v)) return {};
    if (v.results !== undefined && (v.results === null || typeof v.results !== "object" || Array.isArray(v.results))) v.results = {};
    return v;
  } catch {
    return {};
  }
}

/** A command such as "constructor" or "__proto__" must not read from Object.prototype. @param {any} last @param {string} cmd */
function ownResult(last, cmd) {
  return last.results && Object.hasOwn(last.results, cmd) ? last.results[cmd] : undefined;
}

/** Writes the cache atomically (a reader never sees half a file). @param {string} p @param {any} data */
function writeLast(p, data) {
  const tmp = `${p}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
    fs.renameSync(tmp, p);
  } catch {
    // rename over a file another process holds open can fail on Windows: fall back to a plain write
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(p, JSON.stringify(data, null, 1));
  }
}

/** @param {any} entry @param {string} treeHash @param {any} last @param {boolean} [allowUnsigned] */
function cacheIsValid(entry, treeHash, last, allowUnsigned = false) {
  if (!entry || entry.treeHash !== treeHash || entry.completed !== true || entry.treeChanged) return false;
  // a "stale" mark newer than the run means something changed the tree outside the hash's sight
  if (last.staleSince && entry.finishedAt && last.staleSince > entry.finishedAt) return false;
  // a result that agent-verify did not write (typed by hand, copied from elsewhere) is not proof
  return verify(entry, allowUnsigned);
}

/** @param {import("./config.mjs").Config} config @param {string} root */
function paths(config, root) {
  const logsDir = path.resolve(root, config.logsDir);
  return { logsDir, lastPath: path.join(logsDir, "last.json") };
}

/**
 * Runs one check and returns its verdict. The same tree + the same command returns the cached verdict
 * (`cached: true`) unless `force` is set.
 * @param {{root: string, config: import("./config.mjs").Config, check: import("./config.mjs").Check & {name: string}, force?: boolean, timeoutMs?: number, by?: string}} args
 *   `by`: who runs it ("hook"), when that is not the agent or a person in their own shell.
 * @returns {Promise<any>}
 */
export async function runCheck({ root, config, check, force = false, timeoutMs, by }) {
  // a mistyped --cwd must be an error, not a freshly created folder in which the command then "passes"
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`working directory does not exist: ${root}`);
  const { logsDir, lastPath } = paths(config, root);
  fs.mkdirSync(logsDir, { recursive: true });
  const limit = timeoutMs ?? check.timeoutMs ?? config.timeoutMs;
  const treeHash = computeTreeHash(root, config);
  const last = readLast(lastPath);
  const cached = ownResult(last, check.cmd);
  // only a PASS is served from the cache: a failure (a flaky test, a service that was down) gets a fresh run
  if (!force && cached?.ok === true && cacheIsValid(cached, treeHash, last)) return { ...cached, cached: true };

  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  // Windows forbids some characters in file names; a colon would even open an NTFS alternate data stream.
  const logFile = path.join(logsDir, `${ts}-${check.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")}.log`);
  const logStream = fs.createWriteStream(logFile);
  const capture = new Capture(logStream, { limitBytes: config.outputLimitBytes, redact: config.redact, env: { ...readEnvFiles(root), ...process.env }, patterns: config.redactPatterns });
  const started = Date.now();
  const win = process.platform === "win32";
  const child = spawn(check.cmd, {
    cwd: root,
    shell: true,
    detached: !win, // own process group on POSIX so the whole tree can be killed
    env: { ...process.env, FORCE_COLOR: "0", CI: process.env.CI || "1" },
    windowsHide: true,
  });

  const changedMeanwhile = () => {
    try {
      return computeTreeHash(root, config) !== treeHash;
    } catch {
      return true;
    }
  };

  return new Promise((resolve) => {
    let timedOut = false;
    let finalized = false;

    // Kill the WHOLE process tree: with a shell, killing only the shell leaves the real worker running,
    // keeps stdout open and the run would hang forever.
    const killTree = () => {
      try {
        if (win) execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        else process.kill(-/** @type {number} */ (child.pid), "SIGKILL");
      } catch {
        // already gone
      }
    };

    /** @type {NodeJS.Timeout | undefined} */
    let fallback;
    // if this process is interrupted (Ctrl-C, a parent that gives up), do not leave the check running behind it
    const interrupts = /** @type {NodeJS.Signals[]} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
    const onInterrupt = (/** @type {NodeJS.Signals} */ sig) => {
      killTree();
      process.exit(128 + (sig === "SIGINT" ? 2 : sig === "SIGHUP" ? 1 : 15));
    };
    for (const sig of interrupts) process.once(sig, onInterrupt);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      // if the streams still do not close, finish anyway: never hang the caller
      fallback = setTimeout(() => finalize(null, "SIGKILL"), 3000);
    }, Math.min(limit, MAX_TIMER_MS));

    /** @param {Buffer} d */
    const onData = (d) => capture.write(d);
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => capture.write(`\n[agent-verify] spawn error: ${err.message}\n`));
    child.on("close", (code, signal) => finalize(code, signal));

    /** @param {number|null} code @param {string|null} signal */
    function finalize(code, signal) {
      if (finalized) return;
      finalized = true;
      clearTimeout(timer);
      clearTimeout(fallback);
      for (const sig of interrupts) process.removeListener(sig, onInterrupt);
      capture.end();
      logStream.end();
      const text = capture.text();
      const verdict = analyze({ text, code, signal, timedOut, timeoutMs: limit, check, options: config, omittedBytes: capture.omittedBytes });
      const result = {
        command: check.cmd,
        name: check.name,
        treeHash,
        ...verdict,
        durationMs: Date.now() - started,
        logPath: path.relative(root, logFile).split(path.sep).join("/"),
        logBytes: capture.logBytes,
        ...(capture.omittedBytes ? { outputOmittedBytes: capture.omittedBytes } : {}),
        finishedAt: new Date().toISOString(),
        completed: !timedOut && !signal,
        // an edit made while the check ran: nobody can say which version was tested
        ...(changedMeanwhile() ? { treeChanged: true } : {}),
        ...(by ? { by } : {}),
        cached: false,
      };
      // red, then green, and not a character of the project changed in between: the green one is luck until proven otherwise.
      // Only runs from the same place are compared: a sandbox can fail what passes outside of it.
      const before = cached && cached.treeHash === treeHash && cached.by === by && !cached.treeChanged ? cached : null;
      const failedRuns = before ? (before.ok ? (before.unstable?.failedRuns ?? 0) : (before.failedRuns ?? 1)) : 0;
      if (!result.ok) result.failedRuns = failedRuns + 1;
      else if (failedRuns) result.unstable = before.unstable ?? { failedRuns, reason: before.reason, failures: (before.failures ?? []).slice(0, 5).map((/** @type {any} */ f) => String(f.line).slice(0, 200)) };
      result.sig = sign(result);
      // no access to the key (an agent's sandbox can hide the home folder): say so instead of leaving a riddle
      if (result.sig === undefined) result.unsigned = true;
      const stored = withLock(lastPath, () => {
        const fresh = readLast(lastPath);
        fresh.results = fresh.results || {};
        fresh.results[check.cmd] = result;
        writeLast(lastPath, fresh);
      });
      if (!stored.locked) result.notStored = "another process held the lock of the cache; this result is not a stored proof, run the check again";
      resolve(result);
    }
  });
}

/**
 * Is the cached PASS valid for the CURRENT tree? Use it as a gate before a push or a release.
 * @param {{root: string, config: import("./config.mjs").Config, check: import("./config.mjs").Check & {name: string}, allowUnsigned?: boolean}} args
 */
export function checkStatus({ root, config, check, allowUnsigned = false }) {
  const { lastPath } = paths(config, root);
  const current = computeTreeHash(root, config);
  const last = readLast(lastPath);
  const e = ownResult(last, check.cmd);
  const valid = !!(e && cacheIsValid(e, current, last, allowUnsigned) && e.ok === true);
  let reason = null;
  if (!e) reason = "no cached result";
  else if (e.treeHash !== current) reason = "tree changed since the run";
  else if (e.unsigned === true && e.sig === undefined && !allowUnsigned) reason = "the run could not sign its result (it ran in a sandbox that hides the key); run the check again outside it";
  else if (!verify(e, allowUnsigned)) reason = "the stored result has no valid signature (it was not written by agent-verify on this machine); run the check again";
  else if (e.treeChanged) reason = "the tree changed while the check was running; run it again";
  else if (!e.ok) reason = `last run failed: ${e.reason}`;
  else if (!cacheIsValid(e, current, last, allowUnsigned)) reason = "marked stale after the run";
  return {
    name: check.name,
    command: check.cmd,
    valid,
    currentTreeHash: current,
    cachedTreeHash: e?.treeHash ?? null,
    cachedExitCode: e?.exitCode ?? null,
    cachedOk: e?.ok ?? null,
    finishedAt: e?.finishedAt ?? null,
    staleSince: last.staleSince ?? null,
    reason,
  };
}

/**
 * The stored result of the last run of a check, whatever the tree was then. Null when it never ran.
 * @param {{root: string, config: import("./config.mjs").Config, check: import("./config.mjs").Check & {name: string}}} args
 * @returns {any}
 */
export function lastResult({ root, config, check }) {
  const { lastPath } = paths(config, root);
  return ownResult(readLast(lastPath), check.cmd) ?? null;
}

/**
 * Marks every cached result as stale (call it from a hook after something that can change the tree
 * without a visible diff). The next run re-executes.
 * @param {{root: string, config: import("./config.mjs").Config}} args
 */
export function markStale({ root, config }) {
  const { logsDir, lastPath } = paths(config, root);
  fs.mkdirSync(logsDir, { recursive: true });
  const r = withLock(lastPath, () => {
    const last = readLast(lastPath);
    last.staleSince = new Date().toISOString();
    writeLast(lastPath, last);
    return { staleSince: last.staleSince };
  });
  if (!r.locked) throw new Error(`another process holds ${lastPath}.lock; nothing was marked stale, try again`);
  return r.value;
}
