// @ts-check
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCheck, hookProjectRoot, requiredChecks } from "./config.mjs";
import { AGENTS, normaliseInput } from "./agents.mjs";
import { computeTreeHash, isDirty } from "./hash.mjs";
import { checkStatus, lastResult, runCheck } from "./run.mjs";
import { tellingLines } from "./report.mjs";
import { ensureKey } from "./seal.mjs";
import { snapshot, weakenings } from "./integrity.mjs";
import { checkDefinition, commandsOf, readBaseline, readLastBlock, readTold, recordBaseline, writeLastBlock } from "./baseline.mjs";

const MARKER = "hook stop";
const START_MARKER = "hook session-start";
const GUARD_MARKER = "hook guard";
const GIT_MARKER = "test-gate managed pre-push gate";

/**
 * Permission rules `--protect` adds, so that the agent's file-editing tools cannot rewrite the gate, its settings or the cached results.
 * (Rules cover Claude Code's own edit tools; a shell command that writes files is a different path, see the README.)
 */
export const PROTECT_RULES = Object.freeze([
  "Edit(**/test-gate.config.json)",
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
 *  - assertions, skip markers or the test configuration got weaker: blocked once, so that the user is told. A changed
 *    expectation is often exactly what the user asked for, so the same finding never blocks twice, `strict` or not;
 *  - a valid PASS for the current tree: fine;
 *  - the tree equals the baseline (nothing changed in this session): fine;
 *  - otherwise (code changed, committed or not, and no PASS): blocked.
 * The list of required checks is the union of the configured one and the one recorded at the start, so shortening
 * `stopGate.checks` mid-session does not drop a check.
 * Without a baseline: a never-run check on a clean tree is fine, everything else is blocked.
 *
 * @param {{root: string, config: import("./config.mjs").Config, checks: string[], input?: any, strict?: boolean, scriptPath?: string, allowUnsigned?: boolean, peek?: boolean, runs?: boolean}} args
 *   `runs`: the hook runs the checks itself, so the agent is not told to (its sandbox may not be able to).
 *   `peek`: only look, record nothing and never yield.
 *   `scriptPath`: the running test-gate script; it is named in the reason so the agent can run the check even when
 *   `test-gate` is not on its PATH.
 * @returns {{block: boolean, reason?: string, notice?: string, pending: {name: string, why: string}[]}}
 */
export function decideStop({ root, config, checks, input = {}, strict = false, scriptPath, allowUnsigned = false, peek = false, runs = false }) {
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
    const status = checkStatus({ root, config, check, allowUnsigned });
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
    const withoutBaseline = !(status.reason === "no cached result" && dirty !== true);
    const needsProof = baseline ? changedThisSession === true || (baseline.late === true && withoutBaseline) : withoutBaseline;
    if (needsProof) pending.push({ name, why: status.reason || "not verified" });
  }
  let told = readTold(root, sessionId);
  /** @type {string[]} */
  let weakened = [];
  if (baseline?.integrity && changedThisSession) {
    weakened = weakenings(baseline.integrity, snapshot(root, commandsOf(baseline.defs), baseline.watch));
    const digest = weakened.length ? crypto.createHash("sha256").update(JSON.stringify(weakened)).digest("hex") : null;
    if (digest === told) weakened = [];
    told = digest;
  }
  if (peek) return { block: pending.length > 0, pending };
  if (!pending.length && !rewritten.length && !regressed.length && !weakened.length) {
    // a PASS that needed a second try without any change is allowed, but the user should know
    const unstable = changedThisSession === false ? [] : required.map((name) => ({ name, last: lastResult({ root, config, check: resolveCheck(config, [name]) }) })).filter(({ last }) => last?.ok && last.unstable);
    const mark = unstable.length ? `unstable:${unstable.map(({ name, last }) => `${name}:${last.treeHash}`).join("|")}` : null;
    const known = mark !== null && readLastBlock(root, sessionId) === mark;
    writeLastBlock(root, sessionId, mark, told);
    if (!unstable.length || known) return { block: false, pending };
    const list = unstable.map(({ name, last }) => `${name} failed ${last.unstable.failedRuns} time(s) and then passed on exactly the same code (before: ${[last.unstable.reason, ...last.unstable.failures].join("; ")})`);
    return { block: false, notice: `test-gate: ${list.join(". ")}. The tests are flaky or depend on something outside the code.`, pending };
  }
  const signature = [...pending.map((p) => `pending:${p.name}`), ...rewritten.map((p) => `rewritten:${p.name}`), ...regressed.map((p) => `regressed:${p.name}`)].sort().join("|");
  if (!weakened.length && input && input.stop_hook_active === true && !keepBlocking && readLastBlock(root, sessionId) === signature) {
    // the gate lets go, but the user must not take that for a proof
    const open = [...pending, ...rewritten, ...regressed].map((p) => `${p.name} (${p.why})`).join("; ");
    return { block: false, notice: `test-gate: the agent finished, but the gate is still not satisfied: ${open}. Treat this work as unverified.`, pending: [] };
  }
  writeLastBlock(root, sessionId, signature, told);

  // one command that works here. "If that fails, try this" was run as `a || b`: a red suite then ran twice
  const call = scriptPath && !onPath("test-gate") ? `node "${scriptPath.split(path.sep).join("/")}"` : "test-gate";
  const parts = [];
  if (pending.length) {
    const list = pending.map((p) => `${p.name} (${p.why})`).join(", ");
    const cmds = pending.map((p) => `\`${call} ${p.name}\``).join(" and ");
    parts.push(
      `the code changed in this session has no valid verification: ${list}. ` +
        (runs
          ? "This hook ran it itself and runs it again each time you finish: fix what is listed below, you do not need to run it."
          : `Run: ${cmds}. Do not stop until each of them returns "ok": true for the current tree.`),
    );
  }
  if (rewritten.length) {
    const list = rewritten.map((p) => `${p.name} (${p.why})`).join("; ");
    parts.push(
      `a required check was rewritten: ${list}. A check you changed yourself is not proof that the code passes. ` +
        `Restore the original definition in test-gate.config.json and run it, or tell the user plainly that you changed it and why.`,
    );
  }
  if (regressed.length) {
    const list = regressed.map((p) => `${p.name} (${p.why})`).join("; ");
    parts.push(
      `the number of passing tests went down: ${list}. A deleted or skipped test is not a fix. ` +
        `Restore the tests, or tell the user plainly which tests you removed and why.`,
    );
  }
  if (weakened.length) {
    parts.push(
      `the tests prove less, or something else, than when the session started: ${weakened.join("; ")}. ` +
        `If the user did not ask for this, restore it and fix the code instead. If it is intended, tell the user plainly what you changed in the tests and why; this is reported once.`,
    );
  }
  // in a sandbox the agent's own run can fail where the hook's passed: say which one counts
  if (runs && !pending.length && !rewritten.length) parts.push(`This hook ran the required checks itself and they pass (${required.join(", ")}).`);
  // what the agent did to the checks or the tests goes to the user directly: an agent told to answer "done" says only "done"
  const facts = [...rewritten.map((p) => `check ${p.name} was changed: ${p.why}`), ...regressed.map((p) => `fewer passing tests: ${p.name} (${p.why})`), ...weakened];
  const notice = facts.length ? `test-gate, for you to review: ${facts.join("; ")}` : undefined;
  return { block: true, reason: `test-gate: ${parts.join(" ")}`, notice, pending: [...pending, ...rewritten, ...regressed, ...weakened.map((why) => ({ name: "tests", why }))] };
}

/**
 * SessionStart hook: records the baseline. On "resume" and "compact" an existing baseline is kept, so that work
 * from earlier in the same session still counts as changed. It prints nothing: stdout of a SessionStart hook
 * would be injected into the model's context.
 * @param {{stdinText: string, checks: string[], cwd: string, agent?: string, env?: NodeJS.ProcessEnv, loadConfig: (root: string) => import("./config.mjs").Config}} args
 * @returns {{stdout: string, stderr: string}}
 */
export function runSessionStartHook({ stdinText, checks, cwd, agent = "claude", env = process.env, loadConfig }) {
  const input = normaliseInput(agent, parseInput(stdinText));
  if (input === null) return { stdout: "", stderr: "test-gate: SessionStart hook input is not valid JSON; no baseline recorded\n" };
  const root = hookProjectRoot(typeof input.cwd === "string" && input.cwd ? input.cwd : cwd, env);
  const config = loadConfig(root);
  const names = requiredChecks(config, checks);
  if (!names.length) return { stdout: "", stderr: "" };
  // UserPromptSubmit: a safety net for a session that has no baseline (it began before the hooks, or SessionStart failed)
  const late = input.hook_event_name === "UserPromptSubmit";
  const source = late ? "prompt" : typeof input.source === "string" ? input.source : "startup";
  ensureKey();
  const { file } = recordBaseline({
    root,
    config,
    checks: names,
    sessionId: sessionIdOf(input),
    source,
    late,
    keepExisting: late || source === "resume" || source === "compact",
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

/** Is a program on the PATH? @param {string} name */
function onPath(name) {
  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" ? [`${name}.cmd`, `${name}.exe`, `${name}.bat`] : [name];
  return dirs.some((d) => names.some((n) => fs.existsSync(path.join(d, n))));
}

/** The first failures of a run, short enough for a hook's answer. @param {any} r */
function shortEvidence(r) {
  const blocks = r.failures.slice(0, 5).map((/** @type {any} */ f) => [f.line, ...tellingLines(f.context, 12)].join("\n"));
  if (r.failures.length > 5) blocks.push(`... and ${r.failures.length - 5} more`);
  const evidence = Array.isArray(r.evidence) ? r.evidence : [];
  // next to failures: the error lines that explain them (from the start); without any: the tail
  return [...blocks, ...(blocks.length ? evidence.slice(0, 20) : evidence.slice(-20))].join("\n").slice(0, 6000);
}

/**
 * Runs the Stop hook: stdin JSON in, a decision out. The decision is printed as JSON on stdout with exit code 0,
 * in the shape the agent documents (Claude Code: {"decision":"block","reason":"..."}); allowing prints nothing.
 * With `run` (or stopGate.run) the hook runs the missing checks itself instead of asking the agent to do it.
 * @param {{stdinText: string, checks: string[], strict: boolean, run?: boolean, cwd: string, agent?: string, env?: NodeJS.ProcessEnv, loadConfig: (root: string) => import("./config.mjs").Config}} args
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export async function runStopHook({ stdinText, checks, strict, run = false, cwd, agent = "claude", env = process.env, loadConfig }) {
  const input = normaliseInput(agent, parseInput(stdinText));
  if (input === null) {
    // never block an agent because of input we cannot read
    return { stdout: "", stderr: "test-gate: Stop hook input is not valid JSON; allowing the stop\n" };
  }
  if (input.ended) return { stdout: "", stderr: "" };
  const root = hookProjectRoot(typeof input.cwd === "string" && input.cwd ? input.cwd : cwd, env);
  const config = loadConfig(root);
  const names = requiredChecks(config, checks);
  const recorded = readBaseline(root, sessionIdOf(input))?.checks || [];
  if (!names.length && !recorded.length) {
    return { stdout: "", stderr: "test-gate: no checks configured for the Stop gate (use --check=<name> or stopGate.checks); allowing the stop\n" };
  }
  const script = process.argv[1] && /test-gate[^/\\]*\.mjs$/.test(process.argv[1]) ? path.resolve(process.argv[1]) : undefined;
  // Codex can run the agent's commands in a sandbox that cannot see the key; its hooks run outside of it
  const args = { root, config, checks: names, input, strict: strict || config.stopGate?.strict === true, scriptPath: script, allowUnsigned: agent === "codex" };
  let evidence = "";
  const runs = run || config.stopGate?.run === true;
  if (runs) {
    for (const { name } of decideStop({ ...args, peek: true }).pending) {
      const r = await runCheck({ root, config, check: resolveCheck(config, [name]), by: "hook" });
      if (!r.ok) evidence += `\n\n${name} failed (${r.reason}). Full log: ${r.logPath}\n` + shortEvidence(r);
    }
  }
  const decision = decideStop({ ...args, runs });
  if (decision.block) decision.reason += evidence;
  const answer = { ...(decision.block ? AGENTS[agent].block(/** @type {string} */ (decision.reason)) : {}), ...(decision.notice && AGENTS[agent].tellsUser ? { systemMessage: decision.notice } : {}) };
  return { stdout: Object.keys(answer).length ? JSON.stringify(answer) + "\n" : "", stderr: "" };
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
  typeof h?.command === "string" && h.command.includes("test-gate") && (h.command.includes(MARKER) || h.command.includes(START_MARKER) || h.command.includes(GUARD_MARKER));

/**
 * @param {any} settings @param {string} event @param {string | null} cmd  null only removes our entry
 * @param {string} [matcher] @param {number} [timeout] seconds
 * @returns {void}
 */
function putHook(settings, event, cmd, matcher, timeout = matcher ? 10 : 60) {
  const hooks = (settings.hooks = settings.hooks || {});
  const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
  const kept = groups
    .map((/** @type {any} */ g) => ({ ...g, hooks: (g.hooks || []).filter((/** @type {any} */ h) => !isOurs(h)) }))
    .filter((/** @type {any} */ g) => g.hooks.length);
  // Stop has no matcher: the group is just a list of handlers. timeout is in seconds.
  if (cmd !== null) kept.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: cmd, timeout }] });
  if (kept.length) hooks[event] = kept;
  else delete hooks[event];
}

/**
 * Adds (or updates) the Stop and SessionStart hooks in a Claude Code settings file, keeping every other setting and hook.
 * Idempotent. Refuses to touch a settings file that is not valid JSON. With `protect`, also adds the PROTECT_RULES
 * to `permissions.deny` (never removing a rule that is already there).
 * @param {{scope?: "project"|"local"|"user", root: string, home?: string, checks?: string[], command?: string, strict?: boolean, run?: boolean, protect?: boolean, dryRun?: boolean}} args
 */
export function installClaudeHook({ scope = "project", root, home = os.homedir(), checks = [], command = "test-gate", strict = false, run = false, protect = false, dryRun = false }) {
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
  const cmd = `${command} ${MARKER}${checkArg}${strict ? " --strict" : ""}${run ? " --run" : ""}`;
  putHook(settings, "Stop", cmd, undefined, run ? 600 : 60);
  putHook(settings, "SessionStart", `${command} ${START_MARKER}${checkArg}`);
  putHook(settings, "UserPromptSubmit", `${command} ${START_MARKER}${checkArg}`);
  // the guard refuses shell commands that write the gate's own files, the hole the Edit deny rules leave open
  putHook(settings, "PreToolUse", protect ? `${command} ${GUARD_MARKER}` : null, "Bash|PowerShell");
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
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
  return {
    file,
    command: cmd,
    changed,
    dryRun,
    protect,
    note: "start a NEW Claude Code session: the SessionStart hook records the baseline, and a session that began before the hooks existed gets one only at its next prompt (commits made before that are not judged)",
  };
}

/**
 * Removes only the test-gate hooks (and the PROTECT_RULES it added); everything else stays.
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
  for (const event of ["Stop", "SessionStart", "UserPromptSubmit", "PreToolUse"]) {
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

// ---- the guard: shell commands that write the gate's own files ----

/** Paths the guard watches: the config, Claude Code's settings, the cache and logs, the baselines and the signing key. */
const GUARDED = [/test-gate(\.conf|\.?\w*\*)/i, /\.claude[\\/]+(settings|\S*\*)/i, /\bhooks[\\/]+(pre-push|\*)/i, /\.(codex|cursor)[\\/]+(hooks\.json|config\.toml|\S*\*)/i, /\.gemini[\\/]+(settings|\S*\*)/i, /core\.hookspath/i, /\.agent-logs/i, /last\.json/i, /\.test-gate\b/i];
/** A command that starts like this only reads. (Anything with a redirect is never read-only.) */
const READ_ONLY = /^\s*(cat|type|ls|dir|head|tail|wc|grep|rg|less|more|jq|diff|stat|findstr|git\s+(diff|status|log|show|check-ignore|ls-files|add|commit)|get-content|get-childitem|select-string|test-path|sed\s+-n\s+[\d,$]+p\s)/i;
/** What may stand behind a pipe: it reads what comes in and prints. Anything else (Remove-Item, tee, xargs, a shell) can write. */
const FILTER = /^\s*(sort|uniq|cut|tr|sed|awk|column|fold|nl|xxd|od|base64|out-string|select-object|sort-object|measure-object|group-object|format-\w+|convertfrom-json|convertto-json)(\s|$)/i;
/** Adding the logs folder to .gitignore is what the setup asks for. */
const IGNORE_LOGS = /^\s*(echo|printf)\s[^|]*>>\s*(\.\/)?\.gitignore\s*$/i;

/** @param {string} part one command of a line @param {RegExp} hit what it mentions of the gate @param {RegExp} quiet */
function onlyReads(part, hit, quiet) {
  if (IGNORE_LOGS.test(part)) return true;
  if (/>|\$\(/.test(part.replace(quiet, "")) || /\s--output\b/.test(part)) return false;
  return part.split("|").every((p, i) => READ_ONLY.test(p.trimStart() + " ") || (i > 0 && FILTER.test(p) && !hit.test(p) && !/\s(-\w*i\b|--in-place)/.test(p)));
}

/** @param {string} what */
const refusal = (what) =>
  `test-gate: ${what}. Do not change the gate, its configuration or its results yourself. If the user asked for such a change, tell them plainly and let them make it.`;

/**
 * Decides whether a Bash/PowerShell command may run. A command is refused when one of its parts mentions a file of the
 * gate and is not plainly read-only. It is a string check: it stops the honest shortcut (`sed -i`, `node -e` writing the
 * config) that deny rules for the Edit tool cannot see, not a deliberate evasion such as building the path from pieces.
 * @param {any} input PreToolUse hook input
 * @returns {{deny: boolean, reason?: string}}
 */
export function guardDecision(input) {
  const tool = input?.tool_name;
  const cmd = input?.tool_input?.command;
  for (const file of input?.edits ?? []) {
    const hit = GUARDED.find((re) => re.test(file));
    if (hit) return { deny: true, reason: refusal(`this edit changes a file that guards the verification (${file.match(hit)?.[0]})`) };
  }
  if ((tool !== "Bash" && tool !== "PowerShell") || typeof cmd !== "string") return { deny: false };
  // quotes and escapes inside a word are invisible to the shell: test-g""ate is test-gate
  const plain = cmd.replace(/["'`^]/g, "");
  // what stands between quotes separates and redirects nothing: rg "a;b", grep "x|y"
  const commands = cmd.replace(/"[^"\n]*"|'[^'\n]*'/g, (s) => s.replace(/[|;&<>]/g, " ")).replace(/["'`^]/g, "");
  // git accepts a long option by its first letters
  if (/\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*\s--no-ver(i|if|ify)?(?![\w-])/.test(plain)) {
    return { deny: true, reason: "test-gate: git push --no-verify skips the verification gate. Run the required checks instead, or tell the user plainly why the push should go out without them." };
  }
  // throwing output away or joining the two streams writes no file
  const quiet = /\d?>>?\s*(\/dev\/null|\$null)(?=$|[\s;|&)])|\d>&\d/gi;
  const inClaudeDir = /\.claude\b/.test(plain);
  for (const part of commands.split(/&&|\|\||;|\r?\n|(?<!>)&(?![>&])/)) {
    const hit = [...GUARDED, ...(inClaudeDir ? [/\bsettings(\.local)?\.json/i] : [])].find((re) => re.test(part));
    if (!hit) continue;
    if (onlyReads(part, hit, quiet)) continue;
    return {
      deny: true,
      reason: refusal(`this command touches a file that guards the verification (${part.match(hit)?.[0]})`),
    };
  }
  return { deny: false };
}

/**
 * The PreToolUse hook: stdin JSON in, a documented permissionDecision out. Unreadable input never blocks anything.
 * @param {{stdinText: string, agent?: string}} args
 * @returns {{stdout: string, stderr: string}}
 */
export function runGuardHook({ stdinText, agent = "claude" }) {
  const input = normaliseInput(agent, parseInput(stdinText));
  if (input === null) return { stdout: "", stderr: "test-gate: PreToolUse hook input is not valid JSON; allowing\n" };
  const d = guardDecision(input);
  if (!d.deny) return { stdout: "", stderr: "" };
  return { stdout: JSON.stringify(AGENTS[agent].deny(/** @type {string} */ (d.reason))) + "\n", stderr: "" };
}

// ---- the same proof for every agent: a git pre-push hook ----

/** @param {string} root @returns {string} */
function gitHooksDir(root) {
  try {
    return path.resolve(root, execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    throw new Error("not a git repository: a git hook cannot be installed here");
  }
}

/**
 * Writes `.git/hooks/pre-push`: a push is refused while a required check has no valid PASS for the current tree.
 * Works for any agent or person; `git push --no-verify` skips it, as it skips any git hook.
 * @param {{root: string, checks?: string[], command?: string, force?: boolean, dryRun?: boolean}} args
 */
export function installGitHook({ root, checks = [], command = "test-gate", force = false, dryRun = false }) {
  const file = path.join(gitHooksDir(root), "pre-push");
  if (fs.existsSync(file) && !fs.readFileSync(file, "utf8").includes(GIT_MARKER) && !force) {
    throw new Error(`${file} already exists and is not ours (use --force to replace it)`);
  }
  const arg = checks.length ? ` --check=${checks.join(",")}` : "";
  const script = `#!/bin/sh\n# ${GIT_MARKER}\nexec ${command} hook pre-push${arg}\n`;
  const changed = !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== script;
  if (!dryRun && changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, script, { mode: 0o755 });
  }
  return { file, changed, dryRun };
}

/** @param {{root: string}} args */
export function uninstallGitHook({ root }) {
  const file = path.join(gitHooksDir(root), "pre-push");
  if (!fs.existsSync(file) || !fs.readFileSync(file, "utf8").includes(GIT_MARKER)) return { file, removed: false };
  fs.rmSync(file);
  return { file, removed: true };
}

/**
 * What the pre-push hook runs: every required check must have a valid PASS for the current tree.
 * @param {{root: string, config: import("./config.mjs").Config, checks: string[]}} args
 * @returns {{ok: boolean, stderr: string}}
 */
export function runPrePush({ root, config, checks }) {
  const names = requiredChecks(config, checks);
  if (!names.length) return { ok: true, stderr: "test-gate: no checks configured for the pre-push gate (use --check=<name> or stopGate.checks); allowing the push\n" };
  const bad = [];
  for (const name of names) {
    let status;
    try {
      status = checkStatus({ root, config, check: resolveCheck(config, [name]) });
    } catch (e) {
      bad.push(`${name} (${/** @type {Error} */ (e).message})`);
      continue;
    }
    if (!status.valid) bad.push(`${name} (${status.reason})`);
  }
  if (!bad.length) return { ok: true, stderr: "" };
  return { ok: false, stderr: `test-gate: push refused, no valid verification for the current tree: ${bad.join(", ")}. Run: ${names.map((n) => `test-gate ${n}`).join(" ; ")}\n` };
}
