// @ts-check
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bringIgnored, exportTree } from "./ci.mjs";
import { runCheck, storeBefore } from "./run.mjs";

const PREFIX = "test-gate-before-";

/** @param {string} root @param {string[]} args */
const ask = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

/** What tools and editors leave behind: no test needs it. */
const HARMLESS = /^(\.git|\.idea|\.vscode|\.claude|\.codex|\.DS_Store|Thumbs\.db|coverage|\.coverage|htmlcov|\.nyc_output|\.cache|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.turbo|\.vite|\.agent-logs|.*\.(log|pyc|tmp|swp|tsbuildinfo))$/;

/** Removes a folder of ours. A link in it is removed, never followed. @param {string} p */
function removeTree(p) {
  const s = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!s) return;
  if (s.isSymbolicLink()) {
    try {
      fs.unlinkSync(p);
    } catch {
      fs.rmdirSync(p);
    }
  } else if (s.isDirectory()) {
    for (const f of fs.readdirSync(p)) removeTree(path.join(p, f));
    fs.rmdirSync(p);
  } else fs.rmSync(p, { force: true });
}

/** @param {string} p */
function clean(p) {
  for (let i = 0; i < 10; i++) {
    try {
      return removeTree(p);
    } catch {
      // on Windows a scanner can hold a file for a moment
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** Folders of runs that were killed: they can hold a copy of a .env file. The name carries the process that made them. */
function cleanLeftovers() {
  for (const f of fs.readdirSync(os.tmpdir())) {
    const pid = Number(f.match(/^test-gate-before-(\d+)-/)?.[1]);
    if (!pid || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === "ESRCH") clean(path.join(os.tmpdir(), f));
    }
  }
}

/**
 * What the copy lacks, or shares with the code of today. A failure there can then come from the copy, so it proves nothing.
 * @param {string} top @param {string} commit @param {string} to @param {string} logs
 */
function doubts(top, commit, to, logs) {
  const out = [];
  if (ask(top, ["ls-tree", "-r", "-z", commit]).split("\0").some((l) => l.startsWith("160000 "))) out.push("the submodules are missing");
  const ignored = ask(top, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).split("\0").filter(Boolean).map((f) => f.replace(/\/$/, ""));
  const missing = ignored.filter((f) => {
    const base = /** @type {string} */ (f.split("/").pop());
    if (f.split("/").some((p) => HARMLESS.test(p) || p === logs) || fs.existsSync(path.join(to, f))) return false;
    return !(base === "target" && fs.existsSync(path.join(top, path.dirname(f), "Cargo.toml")));
  });
  if (missing.length) out.push(`files that git ignores are missing: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}`);
  // the installed packages are those of today
  const LOCKS = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock)$/;
  const deps = (/** @type {string} */ text) => {
    try {
      const p = JSON.parse(text);
      return JSON.stringify([p.dependencies, p.devDependencies, p.optionalDependencies, p.peerDependencies, p.overrides]);
    } catch {
      return text;
    }
  };
  const moved = ask(top, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", commit]).split("\0").filter(Boolean).filter((f) => {
    if (LOCKS.test(f)) return true;
    if (!/(^|\/)package\.json$/.test(f)) return false;
    const read = (/** @type {string} */ dir) => (fs.existsSync(path.join(dir, f)) ? deps(fs.readFileSync(path.join(dir, f), "utf8")) : "");
    return read(top) !== read(to);
  });
  if (moved.length) out.push(`the installed packages are those of today, and ${moved.slice(0, 3).join(", ")} changed since that commit`);
  // an editable install points at the code of today
  const plain = (/** @type {string} */ s) => s.replace(/[\\/]+/g, "/").toLowerCase();
  for (const env of ignored.filter((f) => /(^|\/)\.?venv$/.test(f))) {
    const lib = path.join(top, env, "lib");
    const found = [path.join(top, env, "Lib", "site-packages"), ...(fs.existsSync(lib) ? fs.readdirSync(lib).map((d) => path.join(lib, d, "site-packages")) : [])].filter((d) => fs.existsSync(d));
    const own = found.some((d) => fs.readdirSync(d).some((f) => /\.pth$|\.egg-link$|^__editable__.*\.py$/.test(f) && plain(fs.readFileSync(path.join(d, f), "utf8")).split(plain(path.join(top, env))).join("").includes(plain(top))));
    if (own) out.push(`${env} has the project installed in editable mode, so the code of today was tested`);
  }
  return out;
}

/**
 * Runs a check on the code of an earlier commit, in a temporary folder with the dependencies of the project. The project
 * itself, its index and its branches stay as they are. The names of the tests that fail there are stored (signed): the
 * Stop gate does not ask an agent to repair what was broken before it came.
 * @param {{root: string, config: import("./config.mjs").Config, check: import("./config.mjs").Check & {name: string}, ref?: string, by?: string, timeoutMs?: number}} args
 * @returns {Promise<any>}
 */
export async function runBefore({ root, config, check, ref = "HEAD", by, timeoutMs }) {
  let commit, top, prefix;
  try {
    commit = ask(root, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
    top = path.resolve(ask(root, ["rev-parse", "--show-toplevel"]).trim());
    prefix = ask(root, ["rev-parse", "--show-prefix"]).trim();
  } catch {
    throw new Error(`--before: no commit "${ref}" here`);
  }
  cleanLeftovers();
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `${PREFIX}${process.pid}-`)));
  // also when the run is interrupted: that ends the process without a `finally`
  const onExit = () => clean(scratch);
  process.once("exit", onExit);
  try {
    const to = path.join(scratch, "tree");
    fs.mkdirSync(to);
    exportTree(top, commit, to, scratch);
    const there = path.join(to, prefix);
    if (!fs.existsSync(there)) throw new Error(`--before: this folder did not exist in ${commit.slice(0, 12)}`);
    bringIgnored(top, to, [], true);
    const lacks = doubts(top, commit, to, config.logsDir);
    const r = await runCheck({ root: there, config, check, force: true, by, secretsFrom: root, ...(timeoutMs ? { timeoutMs: Math.min(timeoutMs, check.timeoutMs ?? config.timeoutMs) } : {}) });
    return storeBefore({ root, config, check, commit, result: r, doubts: lacks });
  } finally {
    process.removeListener("exit", onExit);
    clean(scratch);
  }
}
