import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// baselines are stored in the user's home by default; tests must never touch the real one
process.env.AGENT_VERIFY_STATE_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), "agent-verify-state-"));

export const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "agent-verify.mjs");

/** Fixture scripts used by the integration tests. They print the same kind of lines real test scripts do. */
export const FIXTURES = {
  "pass.mjs": `console.log("OK  first"); console.log("OK  second"); console.log("ALL TESTS OK");\n`,
  "fail.mjs": `console.log("OK  first"); console.log("FAIL second"); console.log("  expected 1"); console.log("  received 2"); process.exit(1);\n`,
  "failzero.mjs": `console.log("OK  first"); console.log("FAIL second"); console.log("  detail");\n`,
  "nosummary.mjs": `console.log("OK  first"); console.log("OK  second");\n`,
  "crash.mjs": `console.log("starting"); throw new TypeError("boom");\n`,
  "hang.mjs": `console.log("OK  started"); setInterval(() => {}, 1000);\n`,
};

/**
 * Creates a temporary project. By default it is a git repository with one commit.
 * @param {{git?: boolean, files?: Record<string,string>}} [opts]
 */
export function makeProject({ git = true, files = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-verify-"));
  for (const [name, content] of Object.entries({ ...FIXTURES, ...files })) {
    const abs = path.join(dir, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (git) {
    const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
    g("init", "-q");
    g("add", "-A");
    g("commit", "-q", "-m", "init");
  }
  return dir;
}

export function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // a leftover temp folder is harmless
  }
}

/**
 * Runs the CLI as a real process.
 * @param {string} cwd
 * @param {string[]} args
 * @param {string} [input]  text sent to stdin
 */
export function runCli(cwd, args, input = "") {
  // inside `node --test` this variable makes a nested `node --test` behave as a child of the outer run
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  // the `node` inside a check must be the version that runs this suite, not whatever is first on the PATH
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = path.dirname(process.execPath) + path.delimiter + env[pathKey];
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", timeout: 60_000, input, env });
  const lines = (r.stdout || "").split(/\r?\n/).filter(Boolean);
  let json = null;
  try {
    json = JSON.parse(lines[lines.length - 1]);
  } catch {
    // not JSON (help, version, usage errors)
  }
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", lines, json };
}

/** The gate does not block any more, but it tells the user that the proof is missing. @param {string} stdout */
export function letsGo(stdout) {
  const out = JSON.parse(stdout);
  assert.deepEqual(Object.keys(out), ["systemMessage"]);
  assert.match(out.systemMessage, /still not satisfied: unit \([^]*Treat this work as unverified/);
}
