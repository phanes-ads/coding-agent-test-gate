// @ts-check
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { analyze } from "./analyze.mjs";
import { computeTreeHash } from "./hash.mjs";

/** @param {string} p */
function readLast(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

/** @param {any} entry @param {string} treeHash @param {any} last */
function cacheIsValid(entry, treeHash, last) {
  if (!entry || entry.treeHash !== treeHash || entry.completed !== true) return false;
  // a "stale" mark newer than the run means something changed the tree outside the hash's sight
  if (last.staleSince && entry.finishedAt && last.staleSince > entry.finishedAt) return false;
  return true;
}

/** @param {import("./config.mjs").Config} config @param {string} root */
function paths(config, root) {
  const logsDir = path.resolve(root, config.logsDir);
  return { logsDir, lastPath: path.join(logsDir, "last.json") };
}

/**
 * Runs one check and returns its verdict. The same tree + the same command returns the cached verdict
 * (`cached: true`) unless `force` is set.
 * @param {{root: string, config: import("./config.mjs").Config, check: import("./config.mjs").Check & {name: string}, force?: boolean, timeoutMs?: number}} args
 * @returns {Promise<any>}
 */
export async function runCheck({ root, config, check, force = false, timeoutMs }) {
  const { logsDir, lastPath } = paths(config, root);
  fs.mkdirSync(logsDir, { recursive: true });
  const limit = timeoutMs ?? check.timeoutMs ?? config.timeoutMs;
  const treeHash = computeTreeHash(root, config);
  const last = readLast(lastPath);
  const cached = last.results?.[check.cmd];
  if (!force && cacheIsValid(cached, treeHash, last)) return { ...cached, cached: true };

  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  // Windows forbids some characters in file names; a colon would even open an NTFS alternate data stream.
  const logFile = path.join(logsDir, `${ts}-${check.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")}.log`);
  const logStream = fs.createWriteStream(logFile);
  /** @type {Buffer[]} */
  const chunks = [];
  const started = Date.now();
  const win = process.platform === "win32";
  const child = spawn(check.cmd, {
    cwd: root,
    shell: true,
    detached: !win, // own process group on POSIX so the whole tree can be killed
    env: { ...process.env, FORCE_COLOR: "0", CI: process.env.CI || "1" },
    windowsHide: true,
  });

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
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      // if the streams still do not close, finish anyway: never hang the caller
      fallback = setTimeout(() => finalize(null, "SIGKILL"), 3000);
    }, limit);

    /** @param {Buffer} d */
    const onData = (d) => {
      chunks.push(d);
      logStream.write(d);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => chunks.push(Buffer.from(`\n[agent-verify] spawn error: ${err.message}\n`)));
    child.on("close", (code, signal) => finalize(code, signal));

    /** @param {number|null} code @param {string|null} signal */
    function finalize(code, signal) {
      if (finalized) return;
      finalized = true;
      clearTimeout(timer);
      clearTimeout(fallback);
      logStream.end();
      const text = Buffer.concat(chunks).toString("utf8");
      const verdict = analyze({ text, code, signal, timedOut, timeoutMs: limit, check, options: config });
      const result = {
        command: check.cmd,
        name: check.name,
        treeHash,
        ...verdict,
        durationMs: Date.now() - started,
        logPath: path.relative(root, logFile).split(path.sep).join("/"),
        logBytes: Buffer.byteLength(text),
        finishedAt: new Date().toISOString(),
        completed: !timedOut && !signal,
        cached: false,
      };
      const fresh = readLast(lastPath);
      fresh.results = fresh.results || {};
      fresh.results[check.cmd] = result;
      fs.writeFileSync(lastPath, JSON.stringify(fresh, null, 1));
      resolve(result);
    }
  });
}

/**
 * Is the cached PASS valid for the CURRENT tree? Use it as a gate before a push or a release.
 * @param {{root: string, config: import("./config.mjs").Config, check: import("./config.mjs").Check & {name: string}}} args
 */
export function checkStatus({ root, config, check }) {
  const { lastPath } = paths(config, root);
  const current = computeTreeHash(root, config);
  const last = readLast(lastPath);
  const e = last.results?.[check.cmd];
  const valid = !!(e && cacheIsValid(e, current, last) && e.ok === true);
  let reason = null;
  if (!e) reason = "no cached result";
  else if (e.treeHash !== current) reason = "tree changed since the run";
  else if (!e.ok) reason = `last run failed: ${e.reason}`;
  else if (!cacheIsValid(e, current, last)) reason = "marked stale after the run";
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
  return readLast(lastPath).results?.[check.cmd] ?? null;
}

/**
 * Marks every cached result as stale (call it from a hook after something that can change the tree
 * without a visible diff). The next run re-executes.
 * @param {{root: string, config: import("./config.mjs").Config}} args
 */
export function markStale({ root, config }) {
  const { logsDir, lastPath } = paths(config, root);
  fs.mkdirSync(logsDir, { recursive: true });
  const last = readLast(lastPath);
  last.staleSince = new Date().toISOString();
  fs.writeFileSync(lastPath, JSON.stringify(last, null, 1));
  return { staleSince: last.staleSince };
}
