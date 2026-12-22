// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveCheck, CONFIG_FILE } from "./config.mjs";
import { runCheck, checkStatus, markStale } from "./run.mjs";

const HELP = `agent-verify - a deterministic verification runner for AI coding agents

Usage:
  agent-verify <check-name | "shell command"> [--force] [--timeout=<ms>] [--cwd=<dir>]
  agent-verify --status <check-name | "shell command">      is the cached PASS valid for the CURRENT tree? (exit 0 = yes)
  agent-verify --mark-stale                                  invalidate every cached result
  agent-verify --version | --help

Prints ONE JSON line: {command, name, treeHash, ok, reason, exitCode, counts, summary, failures, evidence, logPath, cached, ...}.
The exit code mirrors the verdict: 0 only when "ok" is true. Full output goes to <logsDir>/<timestamp>-<name>.log.
A raw command that starts with "-" must come after "--":  agent-verify -- --flag-first-command

Configuration: ${CONFIG_FILE} in the working directory (optional). See the README.`;

/**
 * @param {string[]} argv
 * @returns {{force: boolean, timeoutMs?: number, cwd?: string, statusTarget?: string[], markStale: boolean, help: boolean, version: boolean, positional: string[], error?: string}}
 */
export function parseArgs(argv) {
  const out = { force: false, markStale: false, help: false, version: false, positional: /** @type {string[]} */ ([]) };
  /** @type {any} */
  const res = out;
  let status = false;
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      out.positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === "--force") res.force = true;
    else if (a === "--mark-stale") res.markStale = true;
    else if (a === "--help" || a === "-h") res.help = true;
    else if (a === "--version" || a === "-v") res.version = true;
    else if (a === "--status") status = true;
    else if (a.startsWith("--timeout=")) {
      const n = Number(a.split("=")[1]);
      if (!Number.isFinite(n) || n <= 0) return { ...out, error: `invalid --timeout value: ${a}` };
      res.timeoutMs = n;
    } else if (a.startsWith("--cwd=")) res.cwd = a.slice("--cwd=".length);
    else if (a.startsWith("--")) return { ...out, error: `unknown option: ${a}` };
    else out.positional.push(a);
  }
  if (status) {
    res.statusTarget = out.positional.splice(0);
  }
  return res;
}

/**
 * @param {string[]} argv
 * @param {{cwd?: string, stdout?: {write: (s: string) => any}, stderr?: {write: (s: string) => any}}} [io]
 * @returns {Promise<number>} the process exit code
 */
export async function main(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const args = parseArgs(argv);
  if (args.error) {
    stderr.write(args.error + "\n");
    return 2;
  }
  if (args.help) {
    stdout.write(HELP + "\n");
    return 0;
  }
  if (args.version) {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
    stdout.write(pkg.version + "\n");
    return 0;
  }

  const root = path.resolve(args.cwd ?? io.cwd ?? process.cwd());
  let config;
  try {
    config = loadConfig(root);
  } catch (e) {
    stderr.write(/** @type {Error} */ (e).message + "\n");
    return 2;
  }

  if (args.markStale) {
    stdout.write(JSON.stringify(markStale({ root, config })) + "\n");
    return 0;
  }

  try {
    if (args.statusTarget) {
      if (!args.statusTarget.length) {
        stderr.write("--status needs a check name or a command\n");
        return 2;
      }
      const status = checkStatus({ root, config, check: resolveCheck(config, args.statusTarget) });
      stdout.write(JSON.stringify(status) + "\n");
      return status.valid ? 0 : 1;
    }
    if (!args.positional.length) {
      stderr.write("usage: agent-verify <check-name | \"shell command\"> [--force] [--timeout=ms] | --status <name>\n");
      return 2;
    }
    const result = await runCheck({
      root,
      config,
      check: resolveCheck(config, args.positional),
      force: args.force,
      timeoutMs: args.timeoutMs,
    });
    stdout.write(JSON.stringify(result) + "\n");
    // a failed verdict never exits 0, even when the child exited 0
    return result.ok ? 0 : result.exitCode || 1;
  } catch (e) {
    stderr.write(`agent-verify: ${/** @type {Error} */ (e).message}\n`);
    return 2;
  }
}
