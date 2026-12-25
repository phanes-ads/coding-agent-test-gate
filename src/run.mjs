// @ts-check
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { analyze } from "./analyze.mjs";
import { computeTreeHash, headCommit, partOf, tracked } from "./hash.mjs";
import { withLock } from "./lock.mjs";
import { Capture, knownValues } from "./output.mjs";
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

/**
 * What a pass of this check means, when its own settings differ from those of a plain command: a run without
 * `expectSummary` proves less than one with it, although the command is the same.
 * @param {any} check @returns {string | undefined}
 */
function ruleOf(check) {
  const own = ["expectSummary", "okLine", "failLine", "format", "allowNoTests", "files"].filter((k) => check[k] !== undefined).map((k) => [k, check[k]]);
  return own.length ? crypto.createHash("sha256").update(JSON.stringify(own)).digest("hex").slice(0, 12) : undefined;
}

/** The name under which a check's result is stored. @param {any} check */
const keyOf = (check) => (ruleOf(check) ? `${check.cmd} [${ruleOf(check)}]` : check.cmd);

/** Which files differ between two looks at the tree. @param {Map<string, string>} a @param {Map<string, string>} b */
const changedFiles = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((f) => a.get(f) !== b.get(f));

/** @param {string[] | undefined} files */
const written = (files) => (files?.length ? `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""} changed while the check was running` : "the tree changed while the check was running");
const ADVICE = "if the check writes such files itself, add them to .gitignore; then run it again";
const ADVICE_TRACKED = "somebody edited it meanwhile, or the check itself rewrites it (a formatter): run the formatter first, then the check again";

/** Logs that stay when a new one is written, and entries of the cache. */
const KEEP_LOGS = 50;
const KEEP_RESULTS = 100;

/** Creates the logs folder. A new one ignores itself, so that it never shows up in `git status`. @param {string} dir */
function makeLogsDir(dir) {
  if (fs.mkdirSync(dir, { recursive: true }) === undefined) return;
  try {
    fs.writeFileSync(path.join(dir, ".gitignore"), "*\n", { flag: "wx" });
  } catch {
    // another run was first
  }
}

/** Removes old logs that this tool wrote, except those a stored result points to. Never throws. @param {string} dir @param {any} last @param {string} added */
function pruneLogs(dir, last, added) {
  // only what is on this list: the folder can hold logs of somebody else
  last.logs = [...(Array.isArray(last.logs) ? last.logs : []), added];
  try {
    const used = new Set(Object.values(last.results ?? {}).map((/** @type {any} */ r) => String(r?.logPath).split("/").pop()));
    const old = last.logs.slice(0, -KEEP_LOGS).filter((/** @type {any} */ f) => typeof f === "string" && /^\d{4}-\d\d-\d\dT[^/\\]*\.log$/.test(f) && !used.has(f));
    for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
    last.logs = last.logs.filter((/** @type {any} */ f) => !old.includes(f));
  } catch {
    // housekeeping only
  }
}

/** A failing test's name without its duration or number. @param {string} line */
export const label = (line) => line.trimEnd().replace(/\([\d.]+\s*m?s\)$/, "").replace(/^not ok \d+/, "not ok").replace(/^\d+\) /, "").trim();

/** Reports that do not say which test failed: TAP names only the outer group, two crates of cargo can use the same names. */
const UNNAMED = new Set(["tap", "cargo"]);

/** Reports that put the duration behind a name. In others "(10 ms)" is part of the title. */
const TIMED = new Set(["node-test", "go"]);

/** "FAILED t.py::test[a - b] - message": without the message. Where it is not clear where that begins, the whole line stays. @param {string} line */
function pytestId(line) {
  const test = line.indexOf("::");
  const at = test < 0 ? -1 : line.indexOf(" - ", test);
  if (at < 0 || line.trimEnd().endsWith("]")) return line.trim();
  const open = line.indexOf("[", test);
  if (open < 0 || open > at) return line.slice(0, at);
  const ends = line.split("] - ");
  return ends.length === 2 ? `${ends[0]}]` : line.trim();
}

/** The same with its file, as far as the report names one: every suite that cannot load has the same title. @param {any} f @param {string} root @param {string} format */
function testName(f, root, format) {
  const plain = (/** @type {string} */ s) => s.replace(/^file:(\/\/)?\/?(?=[A-Za-z]:|\/)/, "").replace(/\\/g, "/");
  // Jest adds the time of a slow suite to its file, Go to a package
  const file = plain(String(f.location ?? "").replace(/(:\d+){1,2}$/, "").replace(/\s*\([\d.]+ m?s\)$/, ""));
  const base = plain(root) + "/";
  // the message behind a pytest name can hold an address or a path that is another one in every run
  const line = format === "pytest" ? pytestId(f.line) : (TIMED.has(format) ? label(f.line) : f.line.replace(/^\d+\) /, "").trim()).replace(/^(FAIL\t\S+)\t.*$/, "$1");
  return (f.group ? `${line} [${f.group}]` : line) + (file ? ` (${file.toLowerCase().startsWith(base.toLowerCase()) ? file.slice(base.length) : file})` : "");
}

/** @param {string} logsDir @param {any} check */
const runningPath = (logsDir, check) => path.join(logsDir, `running-${crypto.createHash("sha256").update(keyOf(check)).digest("hex").slice(0, 12)}.json`);

/**
 * The run of this check that is going on right now on exactly this tree, or null.
 * @param {string} logsDir @param {any} check @param {string} treeHash
 * @returns {{pid: number, treeHash: string, startedAt: number, limit: number, by?: string} | null}
 */
function running(logsDir, check, treeHash) {
  try {
    const r = JSON.parse(fs.readFileSync(runningPath(logsDir, check), "utf8"));
    if (r.treeHash !== treeHash || !Number.isInteger(r.pid) || !(r.pid > 0) || !(Date.now() < r.startedAt + r.limit + 10_000)) return null;
    process.kill(r.pid, 0);
    return r;
  } catch (e) {
    // EPERM: it lives, but belongs to somebody else; then its result cannot be waited for either
    return null;
  }
}

/** Whose mark is this? @param {string} mark @param {string} treeHash @returns {"same" | "other" | "dead" | "new" | "gone"} "new": it is being written */
function markState(mark, treeHash) {
  let text;
  let age;
  try {
    text = fs.readFileSync(mark, "utf8");
    age = Date.now() - fs.statSync(mark).mtimeMs;
  } catch {
    return "gone";
  }
  let r;
  try {
    r = JSON.parse(text);
    process.kill(r.pid, 0);
  } catch (e) {
    if (!r) return age < 2000 ? "new" : "dead";
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EPERM") return "dead";
    return "other";
  }
  return r.treeHash === treeHash && Date.now() < r.startedAt + r.limit + 10_000 ? "same" : "other";
}

/** Seconds since the check was started on the current tree, when it is still running. @param {{root: string, config: import("./config.mjs").Config, check: any, treeHash: string}} args @returns {number | null} */
export function runningFor({ root, config, check, treeHash }) {
  const r = running(paths(config, root).logsDir, check, treeHash);
  return r ? Math.round((Date.now() - r.startedAt) / 1000) : null;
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

/** @param {any} entry @param {any} check @param {string} treeHash @param {any} last @param {boolean} [allowUnsigned] */
function cacheIsValid(entry, check, treeHash, last, allowUnsigned = false) {
  if (!entry || entry.rule !== ruleOf(check) || entry.treeHash !== treeHash || entry.completed !== true || entry.treeChanged) return false;
  // a "stale" mark newer than the run means something changed the tree outside the hash's sight
  if (last.staleSince && entry.finishedAt && last.staleSince > entry.finishedAt) return false;
  // a result that test-gate did not write (typed by hand, copied from elsewhere) is not proof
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
 * @param {{root: string, config: import("./config.mjs").Config, check: import("./config.mjs").Check & {name: string}, force?: boolean, timeoutMs?: number, by?: string, secretsFrom?: string}} args
 *   `by`: who runs it ("hook"), when that is not the agent or a person in their own shell.
 *   `secretsFrom`: the project whose env files name the secrets, when `root` is only a copy of it.
 * @returns {Promise<any>}
 */
export async function runCheck({ root, config, check, force = false, timeoutMs, by, secretsFrom = root }) {
  // a mistyped --cwd must be an error, not a freshly created folder in which the command then "passes"
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`working directory does not exist: ${root}`);
  const { logsDir, lastPath } = paths(config, root);
  makeLogsDir(logsDir);
  const limit = timeoutMs ?? check.timeoutMs ?? config.timeoutMs;
  /** @type {Map<string, string>} */
  const filesBefore = new Map();
  const part = partOf(config, check);
  const treeHash = computeTreeHash(root, config, filesBefore, part);
  /** @type {Map<string, string>} */
  const wholeBefore = new Map();
  const wholeTree = part && computeTreeHash(root, config, wholeBefore);
  const last = readLast(lastPath);
  const cached = ownResult(last, keyOf(check));
  // only a PASS is served from the cache: a failure (a flaky test, a service that was down) gets a fresh run
  if (!force && cached?.ok === true && cacheIsValid(cached, check, treeHash, last)) return { ...cached, cached: true };

  const head = headCommit(root);
  const mark = runningPath(logsDir, check);
  const own = () => JSON.stringify({ pid: process.pid, treeHash, startedAt: Date.now(), limit, by });
  const pause = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
  // the same check on the same code is running already (the agent sent it to the background): wait for its result.
  // Creating the mark is the claim, so of several that start in the same moment only one runs
  let claimed = false;
  for (let tries = 0; !force && tries < 100; tries++) {
    const since = new Date().toISOString();
    let other = running(logsDir, check, treeHash);
    if (other && other.by !== by) break;
    if (other) {
      const began = Date.now();
      while (other) {
        if (timeoutMs && Date.now() - began > timeoutMs) throw new Error(`${check.name} is still running (started by another call); this call waited ${timeoutMs} ms for it`);
        await pause(200);
        other = running(logsDir, check, treeHash);
      }
      const now = readLast(lastPath);
      const done = ownResult(now, keyOf(check));
      if (done?.treeHash === treeHash && done.finishedAt >= since && done.completed && verify(done, true)) return { ...done, waited: true };
      continue; // that run was killed
    }
    try {
      fs.writeFileSync(mark, own(), { flag: "wx" });
      claimed = true;
      break;
    } catch {
      // judged by one single reading: the file can change between two
      const state = markState(mark, treeHash);
      if (state === "dead") {
        // whoever removes it still has to claim it like everybody else
        withLock(mark, () => markState(mark, treeHash) === "dead" && fs.rmSync(mark, { force: true }));
      } else if (state === "other") {
        break; // a run on other code: taken over below
      } else await pause(20); // somebody was faster, or it is gone meanwhile
    }
  }
  if (!claimed) {
    try {
      fs.writeFileSync(mark, own());
    } catch {
      // nobody can wait for this run then
    }
  }

  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  // Windows forbids some characters in file names; a colon would even open an NTFS alternate data stream.
  const logFile = path.join(logsDir, `${ts}-${check.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")}.log`);
  const logStream = fs.createWriteStream(logFile);
  const capture = new Capture(logStream, { limitBytes: config.outputLimitBytes, redact: config.redact, env: knownValues(secretsFrom, process.env), patterns: config.redactPatterns });
  const started = Date.now();
  const win = process.platform === "win32";
  const child = spawn(check.cmd, {
    cwd: root,
    shell: true,
    stdio: ["ignore", "pipe", "pipe"], // nobody can answer a check that asks something: it gets the end of the input
    detached: !win, // own process group on POSIX so the whole tree can be killed
    env: { ...process.env, FORCE_COLOR: "0", CI: process.env.CI || "1" },
    windowsHide: true,
  });

  /** @param {string} hash @param {Map<string, string>} files @param {ReturnType<typeof partOf>} of @returns {string[] | null} null: nothing changed; the list is empty when git cannot name the files */
  const changedMeanwhile = (hash, files, of) => {
    /** @type {Map<string, string>} */
    const now = new Map();
    try {
      return computeTreeHash(root, config, now, of) === hash ? null : changedFiles(files, now);
    } catch {
      return [];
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
      fs.rmSync(mark, { force: true });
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
    child.on("error", (err) => capture.write(`\n[test-gate] spawn error: ${err.message}\n`));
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
      const touched = changedMeanwhile(treeHash, filesBefore, part);
      const outside = wholeTree ? changedMeanwhile(wholeTree, wholeBefore, undefined) : touched;
      const advice = touched && tracked(root, touched.slice(0, 5)).length ? ADVICE_TRACKED : ADVICE;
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
        ...(touched ? { treeChanged: true, changedFiles: touched.slice(0, 20), notProof: `${written(touched)}, so this result does not count as proof: ${advice}`, advice } : {}),
        ...(ruleOf(check) ? { rule: ruleOf(check) } : {}),
        // before a push the pass has to belong to the whole project
        ...(wholeTree ? { wholeTree, ...(outside ? { wholeChanged: outside.slice(0, 20) } : {}) } : {}),
        ...(by ? { by } : {}),
        // the names of the failing tests, signed: with them the gate can tell old failures from new ones
        ...(!verdict.ok && verdict.format && !UNNAMED.has(verdict.format) && !timedOut && !signal && verdict.failures.length ? { failing: verdict.failures.map((/** @type {any} */ f) => testName(f, root, String(verdict.format))) } : {}),
        ...(verdict.ok && head ? { head } : {}),
        cached: false,
      };
      // red, then green, and not a character of the project changed in between: the green one is luck until proven otherwise.
      // Only runs from the same place are compared: a sandbox can fail what passes outside of it.
      const before = cached && cached.treeHash === treeHash && cached.by === by && !cached.treeChanged && cached.wholeTree === wholeTree && !cached.wholeChanged ? cached : null;
      const failedRuns = before ? (before.ok ? (before.unstable?.failedRuns ?? 0) : (before.failedRuns ?? 1)) : 0;
      if (!result.ok) result.failedRuns = failedRuns + 1;
      else if (failedRuns) result.unstable = before.unstable ?? { failedRuns, reason: before.reason, failures: (before.failures ?? []).slice(0, 5).map((/** @type {any} */ f) => String(f.line).slice(0, 200)) };
      // failed before on this very code and not now: the last run alone would keep quiet about it
      const seen = [...(before?.failing ?? []), ...(before?.cameAndWent ?? [])].filter((t) => !result.failing?.includes(t));
      if (result.failing && seen.length) result.cameAndWent = [...new Set(seen)].slice(0, 50);
      result.sig = sign(result);
      // no access to the key (an agent's sandbox can hide the home folder): say so instead of leaving a riddle
      if (result.sig === undefined) result.unsigned = true;
      const stored = withLock(lastPath, () => {
        const fresh = readLast(lastPath);
        fresh.results = fresh.results || {};
        fresh.results[keyOf(check)] = result;
        // also after this check ran again and changed nothing: a pass from before is not one for what it wrote
        if (outside) fresh.treeChangedAt = result.finishedAt;
        fresh.runs = [...(Array.isArray(fresh.runs) ? fresh.runs : []), { key: keyOf(check), from: started, to: Date.parse(result.finishedAt), ok: result.ok && !outside }].slice(-100);
        // another session can run the check on its own half-done work: that must not erase what was proven before
        if (result.ok) (fresh.passes ??= {})[keyOf(check)] = result;
        const old = Object.keys(fresh.results).sort((a, b) => String(fresh.results[b]?.finishedAt).localeCompare(String(fresh.results[a]?.finishedAt))).slice(KEEP_RESULTS);
        for (const k of old) {
          delete fresh.results[k];
          delete fresh.passes?.[k];
        }
        pruneLogs(logsDir, fresh, path.basename(logFile));
        writeLast(lastPath, fresh);
      });
      try {
        if (JSON.parse(fs.readFileSync(mark, "utf8")).pid === process.pid) fs.rmSync(mark, { force: true });
      } catch {
        // gone, or taken over by a later run
      }
      if (!stored.locked) result.notStored = "another process held the lock of the cache; this result is not a stored proof, run the check again";
      resolve(result);
    }
  });
}

/**
 * Is the cached PASS valid for the CURRENT tree? Use it as a gate before a push or a release.
 * @param {{root: string, config: import("./config.mjs").Config, check: import("./config.mjs").Check & {name: string}, allowUnsigned?: boolean, whole?: boolean}} args
 *   `whole`: a pass of a check with `files` counts only when nothing at all has changed since.
 */
export function checkStatus({ root, config, check, allowUnsigned = false, whole = false }) {
  const { lastPath } = paths(config, root);
  const part = partOf(config, check);
  const current = computeTreeHash(root, config, undefined, part);
  const last = readLast(lastPath);
  const e = ownResult(last, keyOf(check));
  const passed = !!(e && cacheIsValid(e, check, current, last, allowUnsigned) && e.ok === true);
  const older = passed && whole && part !== undefined && (e.wholeChanged !== undefined || e.wholeTree !== computeTreeHash(root, config));
  const valid = passed && !older;
  let reason = null;
  if (!e) reason = "no cached result";
  else if (older && e.wholeChanged) reason = `${written(e.wholeChanged)}, outside its part of the project ("files"), so this is no pass for the whole project. Does the check write that itself? Name it in its "files" or, if no test reads it, in "ignoreFiles". Then run it again with --force`;
  else if (older) reason = `it passed before files outside its part of the project ("files") changed: run it again with --force`;
  else if (e.treeChanged && e.ok) reason = `${written(e.changedFiles)}, so its result is no proof: ${e.advice ?? ADVICE}`;
  else if (e.treeHash !== current) reason = "tree changed since the run";
  else if (e.unsigned === true && e.sig === undefined && !allowUnsigned) reason = "the run could not sign its result (it ran in a sandbox that hides the key); run the check again outside it";
  else if (e.rule !== ruleOf(check) || !verify(e, allowUnsigned)) reason = "the stored result has no valid signature (it was not written by test-gate on this machine); run the check again";
  else if (!e.ok) reason = `last run failed: ${e.reason}`;
  else if (!cacheIsValid(e, check, current, last, allowUnsigned)) reason = "marked stale after the run";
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
    ...(older ? { older } : {}),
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
  return ownResult(readLast(lastPath), keyOf(check)) ?? null;
}

/** @typedef {{from: number, to: number, ok: boolean}} Run when a run began and ended, in ms */
/** The recent runs in a store, passed or not. @param {any} last @param {any} check @returns {Run[]} */
const runsIn = (last, check) => (Array.isArray(last.runs) ? last.runs : []).filter((/** @type {any} */ r) => r?.key === keyOf(check));
/** @param {string} root @param {import("./config.mjs").Config} config @param {string} name */
export const recentRuns = (root, config, name) => runsIn(readLast(paths(config, root).lastPath), { ...config.checks[name], name });

/**
 * The last pass of a check, whatever the tree was then and whatever ran since. Null when there is none that can be trusted,
 * or when a check rewrote files after it.
 * @param {{root: string, config: import("./config.mjs").Config, check: any, allowUnsigned?: boolean}} args
 * @returns {{from: number, finishedAt: string, treeHash: string, counts: any, runs: Run[]} | null} `from`: when the run began; `runs`: all recent runs of this check
 */
export function lastPass({ root, config, check, allowUnsigned = false }) {
  const last = readLast(paths(config, root).lastPath);
  const passes = last.passes ?? {};
  const e = Object.hasOwn(passes, keyOf(check)) ? passes[keyOf(check)] : null;
  if (!e?.ok || !cacheIsValid(e, check, e.treeHash, last, allowUnsigned)) return null;
  if (typeof last.treeChangedAt === "string" && last.treeChangedAt >= e.finishedAt) return null;
  return { from: Date.parse(e.finishedAt) - e.durationMs, finishedAt: e.finishedAt, treeHash: e.treeHash, counts: e.counts, runs: runsIn(last, check) };
}

/** The part of a failed result that is compared. @param {any} e */
const comparable = (e) => ({ failing: e.failing, ok: e.counts?.ok ?? 0, fail: e.counts?.fail ?? 0, exitCode: e.exitCode ?? null });

/** What failed in the last run, when that run judged exactly this tree and can be trusted. @param {{root: string, config: import("./config.mjs").Config, check: any, treeHash: string, allowUnsigned?: boolean}} args @returns {import("./baseline.mjs").Red | null} */
export function failingNow({ root, config, check, treeHash, allowUnsigned = false }) {
  const e = lastResult({ root, config, check });
  return e && !e.ok && Array.isArray(e.failing) && cacheIsValid(e, check, treeHash, readLast(paths(config, root).lastPath), allowUnsigned) ? comparable(e) : null;
}

/**
 * Marks every cached result as stale (call it from a hook after something that can change the tree
 * without a visible diff). The next run re-executes.
 * @param {{root: string, config: import("./config.mjs").Config}} args
 */
export function markStale({ root, config }) {
  const { logsDir, lastPath } = paths(config, root);
  makeLogsDir(logsDir);
  const r = withLock(lastPath, () => {
    const last = readLast(lastPath);
    last.staleSince = new Date().toISOString();
    writeLast(lastPath, last);
    return { staleSince: last.staleSince };
  });
  if (!r.locked) throw new Error(`another process holds ${lastPath}.lock; nothing was marked stale, try again`);
  return r.value;
}
