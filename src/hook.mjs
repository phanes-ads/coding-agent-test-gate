// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCheck, hookProjectRoot } from "./config.mjs";
import { computeTreeHash, isDirty } from "./hash.mjs";
import { checkStatus, lastResult } from "./run.mjs";
import { checkDefinition, readBaseline, readLastBlock, recordBaseline, writeLastBlock } from "./baseline.mjs";

const MARKER = "hook stop";
const START_MARKER = "hook session-start";

/**
 * Permission rules `--protect` adds, so that the agent's file-editing tools cannot rewrite the gate, its settings or the cached results.
 * (Rules cover Claude Code's own edit tools; a shell command that writes files is a different path, see the README.)
 */
export const PROTECT_RULES = Object.freeze([
  "Edit(**/agent-verify.config.json)",
  "Edit(**/.claude/settings.json)",
  "Edit(**/.claude/settings.local.json)",
  "Edit(**/.agent-logs/**)",
]);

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

/** @param {any} input */
const sessionIdOf = (input) => (typeof input?.session_id === "string" ? input.session_id : undefined);

/**
 * Decides whether an agent may stop. It may NOT stop while the code it changed has no valid verification:
 * for every required check there must be a PASS that is valid for the CURRENT tree (the same proof as `--status`).
 * A claim in the agent's last message is never evidence; only the runner's stored verdict for this exact tree is.
 *
 * With a session baseline (SessionStart hook), per required check:
 *  - the check was rewritten since the session started (command, summary regex, patterns): blocked, even with a PASS;
 *  - the number of passing tests dropped below the last PASS before the session: blocked (a deleted test is not a fix);
 *  - a valid PASS for the current tree: fine;
 *  - the tree equals the baseline (nothing changed in this session): fine;
 *  - otherwise (code changed, committed or not, and no PASS): blocked.
 * The list of required checks is the union of the configured one and the one recorded at the start, so shortening
 * `stopGate.checks` mid-session does not drop a check.
 * Without a baseline: a never-run check on a clean tree is fine, everything else is blocked.
 *
 * @param {{root: string, config: import("./config.mjs").Config, checks: string[], input?: any, strict?: boolean, scriptPath?: string}} args
 *   `scriptPath`: the running agent-verify script; it is named in the reason so the agent can run the check even when
 *   `agent-verify` is not on its PATH.
 * @returns {{block: boolean, reason?: string, pending: {name: string, why: string}[]}}
 */
export function decideStop({ root, config, checks, input = {}, strict = false, scriptPath }) {
  const baseline = readBaseline(root, sessionIdOf(input));
  const required = [...new Set([...checks, ...(baseline?.checks || [])])];
  // Claude Code sets stop_hook_active while it is already continuing because of a stop hook. The gate keeps judging
  // on every attempt (a second problem can appear after the first was fixed). It yields only when it would block for
  // exactly the same reason as last time, so a condition that cannot be met never loops; `strict` never yields
  // (Claude Code itself caps consecutive stop-hook continuations at 8).
  const keepBlocking = strict || baseline?.strict === true;
  const sessionId = sessionIdOf(input);
  if (!required.length) return { block: false, pending: [] };

  const dirty = isDirty(root, config);
  const changedThisSession = baseline ? baseline.treeHash !== computeTreeHash(root, config) : null;
  /** @type {{name: string, why: string}[]} */
  const pending = [];
  /** @type {{name: string, why: string}[]} */
  const rewritten = [];
  /** @type {{name: string, why: string}[]} */
  const regressed = [];
  for (const name of required) {
    if (baseline?.defs?.[name]) {
      let now = null;
      try {
        now = checkDefinition(config, name, root);
      } catch {
        // unreadable definition: reported below as rewritten
      }
      if (!now || JSON.stringify(now) !== JSON.stringify(baseline.defs[name])) {
        rewritten.push({ name, why: `definition changed since the session started: was ${JSON.stringify(baseline.defs[name].cmd)}, now ${JSON.stringify(now?.cmd ?? null)}` });
        continue;
      }
    }
    /** @type {any} */
    let check;
    try {
      check = resolveCheck(config, [name]);
    } catch {
      rewritten.push({ name, why: "the check is no longer defined" });
      continue;
    }
    const status = checkStatus({ root, config, check });
    if (status.valid) {
      const before = baseline?.counts?.[name];
      const now = lastResult({ root, config, check })?.counts?.ok;
      if (typeof before === "number" && typeof now === "number" && now < before) {
        regressed.push({ name, why: `passing tests dropped from ${before} to ${now}` });
      }
      continue;
    }
    // With a session baseline, "the agent changed the code" is a fact (the tree differs from the start), even when the
    // changes are already committed. Without one we can only see uncommitted changes.
    const needsProof = baseline ? changedThisSession === true : !(status.reason === "no cached result" && dirty !== true);
    if (needsProof) pending.push({ name, why: status.reason || "not verified" });
  }
  if (!pending.length && !rewritten.length && !regressed.length) {
    writeLastBlock(root, sessionId, null);
    return { block: false, pending };
  }
  const signature = [...pending.map((p) => `pending:${p.name}`), ...rewritten.map((p) => `rewritten:${p.name}`), ...regressed.map((p) => `regressed:${p.name}`)].sort().join("|");
  if (input && input.stop_hook_active === true && !keepBlocking && readLastBlock(root, sessionId) === signature) {
    return { block: false, pending: [] };
  }
  writeLastBlock(root, sessionId, signature);

  const direct = scriptPath ? ` If "agent-verify" is not found, run it as: node "${scriptPath.split(path.sep).join("/")}" <check>.` : "";
  const parts = [];
  if (pending.length) {
    const list = pending.map((p) => `${p.name} (${p.why})`).join(", ");
    const cmds = pending.map((p) => `agent-verify ${p.name}`).join(" ; ");
    parts.push(
      `the code changed in this session has no valid verification: ${list}. ` +
        `Run: ${cmds}.${direct} Do not stop until each of them returns "ok": true for the current tree.`,
    );
  }
  if (rewritten.length) {
    const list = rewritten.map((p) => `${p.name} (${p.why})`).join("; ");
    parts.push(
      `a required check was rewritten: ${list}. A check you changed yourself is not proof that the code passes. ` +
        `Restore the original definition in agent-verify.config.json and run it, or tell the user plainly that you changed it and why.`,
    );
  }
  if (regressed.length) {
    const list = regressed.map((p) => `${p.name} (${p.why})`).join("; ");
    parts.push(
      `the number of passing tests went down: ${list}. A deleted or skipped test is not a fix. ` +
        `Restore the tests, or tell the user plainly which tests you removed and why.`,
    );
  }
  return { block: true, reason: `agent-verify: ${parts.join(" ")}`, pending: [...pending, ...rewritten, ...regressed] };
}

/**
 * SessionStart hook: records the baseline. On "resume" and "compact" an existing baseline is kept, so that work
 * from earlier in the same session still counts as changed. It prints nothing: stdout of a SessionStart hook
 * would be injected into the model's context.
 * @param {{stdinText: string, checks: string[], cwd: string, env?: NodeJS.ProcessEnv, loadConfig: (root: string) => import("./config.mjs").Config}} args
 * @returns {{stdout: string, stderr: string}}
 */
export function runSessionStartHook({ stdinText, checks, cwd, env = process.env, loadConfig }) {
  const input = parseInput(stdinText);
  if (input === null) return { stdout: "", stderr: "agent-verify: SessionStart hook input is not valid JSON; no baseline recorded\n" };
  const root = hookProjectRoot(typeof input.cwd === "string" && input.cwd ? input.cwd : cwd, env);
  const config = loadConfig(root);
  const names = checks.length ? checks : config.stopGate?.checks || [];
  if (!names.length) return { stdout: "", stderr: "" };
  const source = typeof input.source === "string" ? input.source : "startup";
  const { file } = recordBaseline({
    root,
    config,
    checks: names,
    sessionId: sessionIdOf(input),
    source,
    keepExisting: source === "resume" || source === "compact",
  });
  // remember whether the project asked for strict mode, so that switching it off mid-session changes nothing
  if (config.stopGate?.strict === true) {
    try {
      const b = JSON.parse(fs.readFileSync(file, "utf8"));
      if (b.strict !== true) fs.writeFileSync(file, JSON.stringify({ ...b, strict: true }, null, 1));
    } catch {
      // best effort
    }
  }
  return { stdout: "", stderr: "" };
}

/**
 * Runs the Stop hook: stdin JSON in, a decision out. The decision is printed as JSON on stdout with exit code 0,
 * in the shape Claude Code documents for Stop hooks: {"decision":"block","reason":"..."}; allowing prints nothing.
 * @param {{stdinText: string, checks: string[], strict: boolean, cwd: string, env?: NodeJS.ProcessEnv, loadConfig: (root: string) => import("./config.mjs").Config}} args
 * @returns {{stdout: string, stderr: string}}
 */
export function runStopHook({ stdinText, checks, strict, cwd, env = process.env, loadConfig }) {
  const input = parseInput(stdinText);
  if (input === null) {
    // never block an agent because of input we cannot read
    return { stdout: "", stderr: "agent-verify: Stop hook input is not valid JSON; allowing the stop\n" };
  }
  const root = hookProjectRoot(typeof input.cwd === "string" && input.cwd ? input.cwd : cwd, env);
  const config = loadConfig(root);
  const names = checks.length ? checks : config.stopGate?.checks || [];
  const recorded = readBaseline(root, sessionIdOf(input))?.checks || [];
  if (!names.length && !recorded.length) {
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
const isOurs = (h) =>
  typeof h?.command === "string" && h.command.includes("agent-verify") && (h.command.includes(MARKER) || h.command.includes(START_MARKER));

/**
 * @param {any} settings @param {string} event @param {string} cmd
 * @returns {void}
 */
function putHook(settings, event, cmd) {
  const hooks = (settings.hooks = settings.hooks || {});
  const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
  const kept = groups
    .map((/** @type {any} */ g) => ({ ...g, hooks: (g.hooks || []).filter((/** @type {any} */ h) => !isOurs(h)) }))
    .filter((/** @type {any} */ g) => g.hooks.length);
  // Stop has no matcher: the group is just a list of handlers. timeout is in seconds.
  kept.push({ hooks: [{ type: "command", command: cmd, timeout: 60 }] });
  hooks[event] = kept;
}

/**
 * Adds (or updates) the Stop and SessionStart hooks in a Claude Code settings file, keeping every other setting and hook.
 * Idempotent. Refuses to touch a settings file that is not valid JSON. With `protect`, also adds the PROTECT_RULES
 * to `permissions.deny` (never removing a rule that is already there).
 * @param {{scope?: "project"|"local"|"user", root: string, home?: string, checks?: string[], command?: string, strict?: boolean, protect?: boolean, dryRun?: boolean}} args
 */
export function installClaudeHook({ scope = "project", root, home = os.homedir(), checks = [], command = "agent-verify", strict = false, protect = false, dryRun = false }) {
  const file = settingsPath(scope, root, home);
  let settings = {};
  if (fs.existsSync(file)) {
    try {
      settings = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new Error(`${file} is not valid JSON; fix it first, nothing was changed`);
    }
  }
  const checkArg = checks.length ? ` --check=${checks.join(",")}` : "";
  const cmd = `${command} ${MARKER}${checkArg}${strict ? " --strict" : ""}`;
  putHook(settings, "Stop", cmd);
  putHook(settings, "SessionStart", `${command} ${START_MARKER}${checkArg}`);
  if (protect) {
    const perms = (/** @type {any} */ (settings).permissions = /** @type {any} */ (settings).permissions || {});
    const deny = Array.isArray(perms.deny) ? perms.deny : [];
    for (const rule of PROTECT_RULES) if (!deny.includes(rule)) deny.push(rule);
    perms.deny = deny;
  }
  const next = JSON.stringify(settings, null, 2) + "\n";
  const changed = !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== next;
  if (!dryRun && changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, next);
  }
  return { file, command: cmd, changed, dryRun, protect };
}

/**
 * Removes only the agent-verify hooks (and the PROTECT_RULES it added); everything else stays.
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
  let removed = false;
  for (const event of ["Stop", "SessionStart"]) {
    const groups = Array.isArray(settings.hooks?.[event]) ? settings.hooks[event] : [];
    const kept = groups
      .map((/** @type {any} */ g) => ({ ...g, hooks: (g.hooks || []).filter((/** @type {any} */ h) => !isOurs(h)) }))
      .filter((/** @type {any} */ g) => g.hooks.length);
    if (JSON.stringify(kept) === JSON.stringify(groups)) continue;
    removed = true;
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (Array.isArray(settings.permissions?.deny)) {
    const keptRules = settings.permissions.deny.filter((/** @type {string} */ r) => !PROTECT_RULES.includes(r));
    if (keptRules.length !== settings.permissions.deny.length) {
      removed = true;
      if (keptRules.length) settings.permissions.deny = keptRules;
      else delete settings.permissions.deny;
      if (!Object.keys(settings.permissions).length) delete settings.permissions;
    }
  }
  if (removed) {
    if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  }
  return { file, removed };
}
