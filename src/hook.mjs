// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCheck } from "./config.mjs";
import { isDirty } from "./hash.mjs";
import { checkStatus } from "./run.mjs";

const MARKER = "hook stop";

/**
 * Decides whether an agent may stop. It may NOT stop while the code it changed has no valid verification:
 * for every required check there must be a PASS that is valid for the CURRENT tree (the same proof as `--status`).
 * A claim in the agent's last message is never evidence; only the runner's stored verdict for this exact tree is.
 *
 * Rules, in order, per check:
 *  - a valid PASS for the current tree: fine;
 *  - never run before and the tree is clean (or this is not a git work tree): there is nothing to verify yet, fine;
 *  - anything else (edited since the last run, last run failed, marked stale, never run on a dirty tree): blocked.
 *
 * @param {{root: string, config: import("./config.mjs").Config, checks: string[], input?: any, strict?: boolean, scriptPath?: string}} args
 *   `scriptPath`: the running agent-verify script; it is named in the reason so the agent can run the check even when
 *   `agent-verify` is not on its PATH.
 * @returns {{block: boolean, reason?: string, pending: {name: string, why: string}[]}}
 */
export function decideStop({ root, config, checks, input = {}, strict = false, scriptPath }) {
  // Claude Code sets stop_hook_active while it is already continuing because of a stop hook. By default we let it
  // stop on the second attempt so that a condition that cannot be met never loops; `strict` keeps blocking
  // (Claude Code itself caps consecutive stop-hook continuations).
  if (input && input.stop_hook_active === true && !strict) return { block: false, pending: [] };
  if (!checks.length) return { block: false, pending: [] };

  const dirty = isDirty(root, config);
  /** @type {{name: string, why: string}[]} */
  const pending = [];
  for (const name of checks) {
    const status = checkStatus({ root, config, check: resolveCheck(config, [name]) });
    if (status.valid) continue;
    if (status.reason === "no cached result" && dirty !== true) continue;
    pending.push({ name, why: status.reason || "not verified" });
  }
  if (!pending.length) return { block: false, pending };

  const list = pending.map((p) => `${p.name} (${p.why})`).join(", ");
  const cmds = pending.map((p) => `agent-verify ${p.name}`).join(" ; ");
  const direct = scriptPath ? ` If "agent-verify" is not found, run it as: node "${scriptPath.split(path.sep).join("/")}" <check>.` : "";
  const reason =
    `agent-verify: the code in the working tree has no valid verification: ${list}. ` +
    `Run: ${cmds}.${direct} Do not stop until each of them returns "ok": true for the current tree.`;
  return { block: true, reason, pending };
}

/**
 * @param {string} text
 * @returns {any}
 */
function parseInput(text) {
  try {
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    return null;
  }
}

/**
 * Runs the Stop hook: stdin JSON in, a decision out. The decision is printed as JSON on stdout with exit code 0,
 * in the shape Claude Code documents for Stop hooks: {"decision":"block","reason":"..."}; allowing prints nothing.
 * @param {{stdinText: string, checks: string[], strict: boolean, cwd: string, loadConfig: (root: string) => import("./config.mjs").Config}} args
 * @returns {{stdout: string, stderr: string}}
 */
export function runStopHook({ stdinText, checks, strict, cwd, loadConfig }) {
  const input = parseInput(stdinText);
  if (input === null) {
    // never block an agent because of input we cannot read
    return { stdout: "", stderr: "agent-verify: Stop hook input is not valid JSON; allowing the stop\n" };
  }
  const root = path.resolve(typeof input.cwd === "string" && input.cwd ? input.cwd : cwd);
  const config = loadConfig(root);
  const names = checks.length ? checks : config.stopGate?.checks || [];
  if (!names.length) {
    return { stdout: "", stderr: "agent-verify: no checks configured for the Stop gate (use --check=<name> or stopGate.checks); allowing the stop\n" };
  }
  const script = process.argv[1] && /agent-verify[^/\\]*\.mjs$/.test(process.argv[1]) ? path.resolve(process.argv[1]) : undefined;
  const decision = decideStop({ root, config, checks: names, input, strict: strict || config.stopGate?.strict === true, scriptPath: script });
  return decision.block ? { stdout: JSON.stringify({ decision: "block", reason: decision.reason }) + "\n", stderr: "" } : { stdout: "", stderr: "" };
}

/**
 * @param {"project"|"local"|"user"} scope
 * @param {string} root
 * @param {string} home
 */
function settingsPath(scope, root, home) {
  if (scope === "user") return path.join(home, ".claude", "settings.json");
  if (scope === "local") return path.join(root, ".claude", "settings.local.json");
  return path.join(root, ".claude", "settings.json");
}

/** @param {any} h */
const isOurs = (h) => typeof h?.command === "string" && h.command.includes("agent-verify") && h.command.includes(MARKER);

/**
 * Adds (or updates) the Stop hook in a Claude Code settings file, keeping every other setting and hook.
 * Idempotent. Refuses to touch a settings file that is not valid JSON.
 * @param {{scope?: "project"|"local"|"user", root: string, home?: string, checks?: string[], command?: string, strict?: boolean, dryRun?: boolean}} args
 */
export function installClaudeHook({ scope = "project", root, home = os.homedir(), checks = [], command = "agent-verify", strict = false, dryRun = false }) {
  const file = settingsPath(scope, root, home);
  let settings = {};
  if (fs.existsSync(file)) {
    try {
      settings = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new Error(`${file} is not valid JSON; fix it first, nothing was changed`);
    }
  }
  const cmd = `${command} ${MARKER}${checks.length ? ` --check=${checks.join(",")}` : ""}${strict ? " --strict" : ""}`;
  const hooks = (settings.hooks = settings.hooks || {});
  const groups = Array.isArray(hooks.Stop) ? hooks.Stop : [];
  const kept = groups
    .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isOurs(h)) }))
    .filter((g) => g.hooks.length);
  // Stop has no matcher: the group is just a list of handlers. timeout is in seconds.
  kept.push({ hooks: [{ type: "command", command: cmd, timeout: 60 }] });
  hooks.Stop = kept;
  const next = JSON.stringify(settings, null, 2) + "\n";
  const changed = !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== next;
  if (!dryRun && changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, next);
  }
  return { file, command: cmd, changed, dryRun };
}

/**
 * Removes only the agent-verify Stop hook; everything else stays.
 * @param {{scope?: "project"|"local"|"user", root: string, home?: string}} args
 */
export function uninstallClaudeHook({ scope = "project", root, home = os.homedir() }) {
  const file = settingsPath(scope, root, home);
  if (!fs.existsSync(file)) return { file, removed: false };
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON; fix it first, nothing was changed`);
  }
  const groups = Array.isArray(settings.hooks?.Stop) ? settings.hooks.Stop : [];
  const kept = groups
    .map((/** @type {any} */ g) => ({ ...g, hooks: (g.hooks || []).filter((/** @type {any} */ h) => !isOurs(h)) }))
    .filter((/** @type {any} */ g) => g.hooks.length);
  const removed = JSON.stringify(kept) !== JSON.stringify(groups);
  if (removed) {
    if (kept.length) settings.hooks.Stop = kept;
    else delete settings.hooks.Stop;
    if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  }
  return { file, removed };
}
