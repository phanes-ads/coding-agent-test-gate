// @ts-check
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_FILE, readJson, resolveCheck, findProjectRoot, hookProjectRoot, requiredChecks } from "./config.mjs";
import { AGENTS, normaliseInput } from "./agents.mjs";
import { computeTreeHash, foldersWith, headTime, isDirty, movedSince, otherWorktree, partOf, sameContent, uncommitted } from "./hash.mjs";
import { checkStatus, failingNow, lastPass, lastResult, runCheck, runningFor } from "./run.mjs";
import { namesAll, oldOrNew } from "./old.mjs";
import { tellingLines } from "./report.mjs";
import { ensureKey, stateDir } from "./seal.mjs";
import { QUOTED_WRITE, commandsIn } from "./shell.mjs";
import { findings, snapshot } from "./integrity.mjs";
import { noteCall, noteEnd, sharedWork } from "./work.mjs";
import { OLDER_WORKTREE, adoptBaseline, checkDefinition, commandsOf, definitionChange, isInstalled, markInstalled, readBaseline, readLastBlock, readSeen, readTold, recordBaseline, sessionStart, writeLastBlock } from "./baseline.mjs";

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
 *  - fewer tests pass than when the session started: blocked (a deleted test is not a fix). In strict mode this holds until
 *    the user was told which tests went; an unexplained drop is never let go;
 *  - only tests fail that failed before the session as well (known from a run on that state, see old.mjs): fine;
 *  - assertions, skip markers or the test configuration got weaker: blocked once, so that the user is told. A changed
 *    expectation is often exactly what the user asked for, so the same finding never blocks twice, `strict` or not;
 *  - a valid PASS for the current tree: fine;
 *  - the tree equals the baseline (nothing changed in this session): fine;
 *  - otherwise (code changed, committed or not, and no PASS): blocked.
 * The list of required checks is the union of the configured one and the one recorded at the start, so shortening
 * `stopGate.checks` mid-session does not drop a check.
 * Two sessions in one folder (only with the notes of the plugin, see work.mjs): a session that changed nothing itself is not
 * held, and a pass still counts after somebody else changed files (not in strict mode). The user is told what is unverified.
 * Without a baseline: a never-run check on a clean tree is fine, everything else is blocked.
 *
 * @param {{root: string, config: import("./config.mjs").Config, checks: string[], input?: any, strict?: boolean, scriptPath?: string, elsewhere?: boolean, allowUnsigned?: boolean, peek?: boolean, runs?: boolean}} args
 *   `runs`: the hook runs the checks itself, so the agent is not told to (its sandbox may not be able to).
 *   `peek`: only look, record nothing and never yield.
 *   `scriptPath`: the running test-gate script; it is named in the reason so the agent can run the check even when
 *   `test-gate` is not on its PATH.
 *   `elsewhere`: the agent does not stand in this project, so the reason names the folder and the command goes there.
 * @returns {{block: boolean, reason?: string, notice?: string, pending: {name: string, why: string}[], forced?: string[]}}
 */
export function decideStop({ root, config, checks, input = {}, strict = false, scriptPath, elsewhere = false, allowUnsigned = false, peek = false, runs = false }) {
  const baseline = readBaseline(root, sessionIdOf(input));
  const required = [...new Set([...checks, ...(baseline?.checks || [])])];
  // Claude Code sets stop_hook_active while it is already continuing because of a stop hook. The gate keeps judging
  // on every attempt (a second problem can appear after the first was fixed). It yields only when it would block for
  // exactly the same reason as last time, so a condition that cannot be met never loops; `strict` never yields
  // (Claude Code itself ends the turn at the 9th block in a row; a tool call in between starts the count again).
  const keepBlocking = strict || baseline?.strict === true;
  const sessionId = sessionIdOf(input);
  if (!required.length) return { block: false, pending: [] };
  const folder = root.split(path.sep).join("/");
  const where = elsewhere ? ` in ${folder}` : "";

  const dirty = isDirty(root, config);
  const tree = computeTreeHash(root, config);
  // no baseline, or a late one, and a clean tree: the work can still have been committed during the session
  const committed = !baseline || baseline.late === true ? (headTime(root) ?? 0) >= Math.floor((sessionStart(root, sessionId) ?? Infinity) / 1000) * 1000 : false; // git keeps whole seconds
  const changedThisSession = baseline ? baseline.treeHash !== tree : null;
  // a finding the gate let go of does not block again. For a rewritten check that holds for this state of the code only:
  // its result is no proof, so new code needs a new decision
  const seen = readSeen(root, sessionId);
  const shared = changedThisSession ? sharedWork(root, sessionId, baseline, config) : null;
  const theirs = shared ? `Another session works in this folder as well${shared.files.length ? ` and edited ${some(shared.files, 5)}` : ""}` : "";
  if (shared?.idle) {
    const verified = required.every((name) => Object.hasOwn(config.checks, name) && checkStatus({ root, config, check: resolveCheck(config, [name]), allowUnsigned }).valid);
    if (peek || verified || seen.includes("idle")) return { block: false, pending: [] };
    writeLastBlock(root, sessionId, readLastBlock(root, sessionId), readTold(root, sessionId), [...seen, "idle"]);
    return { block: false, notice: `test-gate: this session changed nothing here, so it was not asked for the checks. ${theirs}: the folder as it is now is unverified.`, pending: [] };
  }
  /** checks that passed on this session's work, before somebody else changed files @type {string[]} */
  const provenBefore = [];
  /** @type {{name: string, why: string}[]} */
  const pending = [];
  /** @type {{name: string, why: string}[]} */
  let rewritten = [];
  /** @type {{name: string, why: string, drop: number}[]} */
  let regressed = [];
  /** @type {{name: string, tests: string[], gone: string[]}[]} */
  const stillRed = [];
  /** checks that differ from the start of the session, which the gate let go of before */
  /** @type {{name: string, why: string}[]} */
  const replaced = [];
  /** @type {{key: string, text: string}[]} */
  const fewer = [];
  const keysOf = () => [...rewritten.map((p) => `rewritten:${p.name}:${p.why}:${tree}`), ...regressed.map((p) => `regressed:${p.name}:${p.why}`)];
  // a part that belongs to a check the gate does not ask for here (--check=) would be judged by nobody: then every check
  // has to have passed on the whole project
  const whole = requiredChecks(config, []).some((n) => Object.hasOwn(config.checks, n) && config.checks[n].files && !required.includes(n));
  /** checks whose stored pass is only good for their part @type {string[]} */
  const forced = [];
  for (const name of required) {
    if (baseline?.defs?.[name]) {
      let now = null;
      try {
        now = checkDefinition(config, name, root);
      } catch {
        // unreadable definition: reported below as rewritten
      }
      if (!now || JSON.stringify(now) !== JSON.stringify(baseline.defs[name])) {
        const why = `definition changed since the session started: ${definitionChange(baseline.defs[name], now)}`;
        if (keepBlocking || !now || seen.filter((s) => s.startsWith(`rewritten:${name}:${why}:`)).length < 2) {
          rewritten.push({ name, why });
          continue;
        }
        // reported and let go of for two states of the code: from here on the new definition is judged like any other, and the user is reminded
        replaced.push({ name, why });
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
    const status = checkStatus({ root, config, check, allowUnsigned, whole });
    if (status.older) forced.push(name);
    const pass = !whole && !status.valid && shared && !keepBlocking && !replaced.some((r) => r.name === name) ? lastPass({ root, config, check, allowUnsigned }) : null;
    const proven = pass !== null && pass.treeHash !== status.currentTreeHash && shared?.onlyOthersSince(name, pass.from, pass.runs) === true;
    if (proven) provenBefore.push(name);
    if (status.valid || proven) {
      const before = baseline?.counts?.[name];
      const now = (proven ? pass : lastResult({ root, config, check }))?.counts?.ok;
      if (typeof before === "number" && typeof now === "number" && now < before) {
        regressed.push({ name, why: `passing tests dropped from ${before} to ${now}`, drop: before - now });
      }
      const earlier = baseline?.earlier?.[name];
      if (typeof before !== "number" && typeof earlier === "number" && typeof now === "number" && now < earlier) fewer.push({ key: `earlier:${name}:${now}`, text: `${name} passes with ${now} tests. The last pass before this session, on an earlier state of this branch, had ${earlier}` });
      continue;
    }
    // With a session baseline, "the agent changed the code" is a fact (the tree differs from the start), even when the
    // changes are already committed. Without one we can only see uncommitted changes.
    const withoutBaseline = !(status.reason === "no cached result" && dirty !== true && !committed);
    // a check that judges a part of the project is only asked for when that part changed
    const part = partOf(config, check);
    const own = part ? status.currentTreeHash : tree;
    const partBefore = part && !whole ? baseline?.parts?.[name] : undefined;
    const changed = changedThisSession === true && partBefore !== own;
    const needsProof = baseline ? changed || (baseline.late === true && withoutBaseline) : withoutBaseline;
    // not asked for, but this session ran it and it is red: its part depends on something that was changed outside of it
    const last = part && changedThisSession && baseline && !needsProof ? lastResult({ root, config, check }) : null;
    const knownRed = last !== null && !last.ok && last.treeHash === own && last.finishedAt >= /** @type {any} */ (baseline).at;
    if (!needsProof && !knownRed) continue;
    const red = baseline ? failingNow({ root, config, check, treeHash: own, allowUnsigned }) : null;
    if (red && baseline) {
      // let go of with another definition: what that one prints cannot be compared
      const v = replaced.some((r) => r.name === name) ? { why: "it is not the check this session began with, so its failures cannot be compared" } : oldOrNew(red, baseline.red?.[name] ?? null, { def: baseline.defs?.[name], passed: typeof baseline.counts?.[name] === "number", late: baseline.late === true });
      if (v.old) stillRed.push({ name, tests: red.failing, gone: lastResult({ root, config, check })?.cameAndWent ?? [] });
      else if (v.drop) regressed.push({ name, why: `passing tests dropped from ${red.ok + v.drop} to ${red.ok}`, drop: v.drop });
      else pending.push({ name, why: `${status.reason}; ${v.why}` });
      continue;
    }
    const since = runningFor({ root, config, check, treeHash: own });
    pending.push({ name, why: since !== null ? `it is running, started ${since} s ago` : status.reason || "not verified" });
  }
  // nobody can tell whether the user or the agent changed a check there, so it is reported once, also in strict mode
  const unsure = baseline?.source === OLDER_WORKTREE && !pending.length && !regressed.length;
  const strictly = keepBlocking && !unsure;
  if (!strictly) {
    rewritten = rewritten.filter((p) => !seen.includes(`rewritten:${p.name}:${p.why}:${tree}`));
    regressed = regressed.filter((p) => !seen.includes(`regressed:${p.name}:${p.why}`));
  }
  let told = readTold(root, sessionId);
  /** @type {string[]} */
  const weakened = [];
  // how much was taken away in total: a drop can show up in a later turn than the removal it comes from
  let gone = 0;
  if (baseline?.integrity && changedThisSession) {
    const digest = (/** @type {string} */ k) => crypto.createHash("sha256").update(k).digest("hex").slice(0, 16);
    const all = findings(baseline.integrity, snapshot(root, commandsOf(baseline.defs), baseline.watch));
    // only what is new is said; what was undone meanwhile would be news again
    for (const f of all) {
      const items = f.items.filter((_, i) => !told.includes(digest(f.keys[i])));
      if (items.length) weakened.push(f.say(items));
      if (f.gone) gone += f.items.length;
    }
    told = all.flatMap((f) => f.keys.map(digest));
  }
  // the user was shown which tests went; holding the agent any longer would not bring them back. What went has to be
  // visible now as well: a test that came back switched off explains nothing
  if (strictly) regressed = regressed.filter((p) => gone < p.drop || !seen.includes(`shown:${p.name}:${p.why}`));
  if (peek) return { block: pending.length > 0, pending, forced };
  if (!pending.length && !rewritten.length && !regressed.length && !weakened.length) {
    // a PASS that needed a second try without any change is allowed, but the user should know
    const unstable = changedThisSession === false ? [] : required.map((name) => ({ name, last: lastResult({ root, config, check: resolveCheck(config, [name]) }) })).filter(({ last }) => last?.ok && last.unstable);
    const mark = unstable.length ? `unstable:${unstable.map(({ name, last }) => `${name}:${last.treeHash}`).join("|")}` : null;
    const known = mark !== null && readLastBlock(root, sessionId) === mark;
    // said once each: tests that were red before, and a check that is not the one the session began with
    const reds = stillRed.map((r) => ({ key: `red:${r.name}:${r.tests.join("|")}:${r.gone.join("|")}`, text: `${r.name} is still red, as it was before this session: ${r.tests.slice(0, 5).join(", ")}${r.tests.length > 5 ? ` and ${r.tests.length - 5} more` : ""}. No other test reports a failure${r.gone.length ? ` in the last run, but on the same code this failed in an earlier one: ${r.gone.slice(0, 5).join(", ")}` : ""}` }));
    const passed = provenBefore.length ? [{ key: `before:${provenBefore.join("|")}:${tree}`, text: `${provenBefore.join(", ")} passed, and this session changed nothing after that. ${theirs}: the folder as it is now is unverified` }] : [];
    const others = replaced.map((r) => ({ key: `replaced:${r.name}:${tree}`, text: `${r.name} passed, but it is not the check this session began with: ${r.why}` }));
    const news = [...reds, ...passed, ...(changedThisSession === false ? [] : [...others, ...fewer])].filter((n) => !seen.includes(n.key));
    writeLastBlock(root, sessionId, mark, told, [...seen, ...news.map((n) => n.key)]);
    const say = news.map((n) => n.text);
    if (!unstable.length || known) return { block: false, ...(say.length ? { notice: `test-gate: ${say.join(". ")}.` } : {}), pending };
    const list = unstable.map(({ name, last }) => `${name} failed ${last.unstable.failedRuns} time(s) and then passed on exactly the same code (before: ${[last.unstable.reason, ...last.unstable.failures].join("; ")})`);
    return { block: false, notice: `test-gate: ${[...say, ...list].join(". ")}. The tests are flaky or depend on something outside the code.`, pending };
  }
  // a run that is going on has its own way out: that is not the same refusal again
  const signature = [...pending.map((p) => `pending:${p.name}${p.why.startsWith("it is running") ? ":running" : ""}`), ...rewritten.map((p) => `rewritten:${p.name}`), ...regressed.map((p) => `regressed:${p.name}`)].sort().join("|");
  if (!weakened.length && input && input.stop_hook_active === true && (!keepBlocking || unsure) && readLastBlock(root, sessionId) === signature) {
    // the gate lets go, but the user must not take that for a proof
    writeLastBlock(root, sessionId, signature, told, [...seen, ...keysOf()]);
    const open = [...pending, ...rewritten, ...regressed].map((p) => `${p.name} (${p.why})`).join("; ");
    return { block: false, notice: `test-gate: the agent finished, but the gate is still not satisfied${where}: ${open}. Treat this work as unverified.${theirs ? ` ${theirs}: the failures can come from there.` : ""}`, pending: [] };
  }
  const explained = regressed.filter((p) => gone >= p.drop);
  writeLastBlock(root, sessionId, signature, told, [...seen, ...explained.map((p) => `shown:${p.name}:${p.why}`)]);
  const moved = baseline && (rewritten.length || regressed.length || weakened.length) ? movedSince(root, Date.parse(baseline.at)) : [];

  // one command that works here. "If that fails, try this" was run as `a || b`: a red suite then ran twice
  const call = scriptPath && !onPath("test-gate") ? `node ${quoted(scriptPath.split(path.sep).join("/"))}` : "test-gate";
  const parts = [];
  if (pending.length) {
    const list = pending.map((p) => `${p.name} (${p.why})`).join(", ");
    const command = (/** @type {string} */ rest) => `\`${call} ${rest}${elsewhere ? ` --cwd=${quoted(folder)}` : ""}\``;
    const cmds = pending.map((p) => command(`${word(p.name)}${forced.includes(p.name) ? " --force" : ""}`)).join(" and ");
    const waits = pending.some((p) => p.why.startsWith("it is running"));
    parts.push(
      `the code changed in this session has no valid verification: ${list}. ` +
        (runs
          ? "This hook ran it itself and runs it again each time you finish: fix what is listed below, you do not need to run it."
          : `Run: ${cmds}.${waits ? " It waits for the run that is going on, it does not start a second one." : ""} Do not stop until each of them returns "ok": true for the current tree.`) +
        // known from a run before the session: the agent must not wait for a green it was not asked to make
        pending
          .map((p) => ({ name: p.name, old: baseline?.red?.[p.name]?.ok ? baseline.red[p.name].failing : [] }))
          .filter((p) => p.old.length && namesAll(baseline?.defs?.[p.name]) && !replaced.some((r) => r.name === p.name))
          .map((p) => ` ${p.name} was red already when this session began (${p.old.slice(0, 5).join(", ")}${p.old.length > 5 ? ` and ${p.old.length - 5} more` : ""}): do not repair that unasked. ${runs ? "Repair" : "Run it anyway, repair"} only what is new, name the old failures to the user and finish.`)
          .join(""),
    );
  }
  if (rewritten.length) {
    const list = rewritten.map((p) => `${p.name} (${p.why})`).join("; ");
    parts.push(
      `a required check was rewritten: ${list}. A check that was changed on the way is not proof that the code passes. ` +
        `Restore the original definition and run it, or tell the user plainly that it changed and why.${keepBlocking && !unsure ? " In strict mode only a new session accepts the new definition: that is for the user to decide." : ""}`,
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
  const byGit = moved.length ? `Git moved this branch during the session (${moved.join("; ")})` : "";
  if (byGit) parts.push(`${byGit}: what came with that is not your change. Do not undo it, tell the user where it came from.`);
  if (theirs) parts.push(`${theirs}: what you did not change is not yours to repair or undo. If a check fails because of that, tell the user so and finish.`);
  // in a sandbox the agent's own run can fail where the hook's passed: say which one counts
  if (runs && !pending.length && !rewritten.length) parts.push(`This hook ran the required checks itself and they pass (${required.join(", ")}).`);
  // what the agent did to the checks or the tests goes to the user directly: an agent told to answer "done" says only "done"
  const facts = [...rewritten.map((p) => `check ${p.name} was changed: ${p.why}`), ...regressed.map((p) => `fewer passing tests: ${p.name} (${p.why})`), ...weakened];
  const notice = facts.length ? `test-gate, for you to review: ${facts.join("; ")}${byGit ? `. ${byGit}, so this can be somebody else's change` : ""}${theirs ? `. ${theirs}, so this can be its change` : ""}` : undefined;
  return { block: true, reason: `test-gate${where}: ${parts.join(" ")}`, notice, pending: [...pending, ...rewritten, ...regressed, ...weakened.map((why) => ({ name: "tests", why }))] };
}

/**
 * SessionStart hook: records the baseline. On "resume" and "compact" an existing baseline is kept, so that work
 * from earlier in the same session still counts as changed. It prints nothing: stdout of a SessionStart hook
 * would be injected into the model's context.
 * @param {{stdinText: string, checks: string[], cwd: string, agent?: string, plugin?: boolean, env?: NodeJS.ProcessEnv, loadConfig: (root: string) => import("./config.mjs").Config}} args
 * @returns {{stdout: string, stderr: string}}
 */
export function runSessionStartHook({ stdinText, checks, cwd, agent = "claude", plugin = false, env = process.env, loadConfig }) {
  const input = normaliseInput(agent, parseInput(stdinText));
  if (input === null) return { stdout: "", stderr: "test-gate: SessionStart hook input is not valid JSON; no baseline recorded\n" };
  const root = hookProjectRoot(typeof input.cwd === "string" && input.cwd ? input.cwd : cwd, env);
  if (agent === "claude" && !plugin) markInstalled(root, sessionIdOf(input));
  const config = loadConfig(root);
  // a name the config does not define is reported when the agent stops
  const names = requiredChecks(config, checks).filter((n) => Object.hasOwn(config.checks, n));
  if (!names.length) {
    // the config belongs to a folder below: say so once, instead of silently judging nothing
    const below = agent === "claude" && input.hook_event_name === "SessionStart" && !fs.existsSync(path.join(root, CONFIG_FILE)) ? foldersWith(root, CONFIG_FILE) : [];
    if (!below.length) return { stdout: "", stderr: "" };
    const list = below.slice(0, 5).join(", ") + (below.length > 5 ? ` and ${below.length - 5} more` : "");
    return { stdout: JSON.stringify({ systemMessage: `test-gate: nothing is verified in this session. ${CONFIG_FILE} is in ${list}, not in the folder this session was opened in. Open the session there, or add a config here.` }) + "\n", stderr: "" };
  }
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
    watched: plugin,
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

/** @param {string[]} items @param {number} n */
const some = (items, n) => items.slice(0, n).join(", ") + (items.length > n ? ` and ${items.length - n} more` : "");

/** A check's name as one word of a command. @param {string} name */
const word = (name) => (/^[\w:.@/-]+$/.test(name) ? name : `"${name}"`);

/** Is a program on the PATH? @param {string} name @param {string} [here] the folder the command runs in */
export function onPath(name, here) {
  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean);
  const win = process.platform === "win32";
  const names = win ? [name, ...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").map((e) => name + e.toLowerCase())] : [name];
  // cmd.exe looks in the current folder first
  if (win && here) dirs.unshift(here);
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
export async function runStopHook(args) {
  const input = normaliseInput(args.agent ?? "claude", parseInput(args.stdinText));
  const env = args.env ?? process.env;
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : args.cwd;
  let root = hookProjectRoot(cwd, env);
  // the agent can stand in another folder when it stops; the project the session was opened in is judged as well
  const home = env.CLAUDE_PROJECT_DIR && fs.existsSync(env.CLAUDE_PROJECT_DIR) ? findProjectRoot(env.CLAUDE_PROJECT_DIR) : root;
  const hasConfig = (/** @type {string} */ dir) => fs.existsSync(path.join(dir, CONFIG_FILE));
  const moved = samePath(home, root) || !fs.existsSync(root) ? null : otherWorktree(home, root);
  // the agent stands at the top of the worktree, the project is a folder in it
  if (moved && !hasConfig(root) && hasConfig(moved.same)) root = moved.same;
  if (moved) adoptBaseline(root, sessionIdOf(input), args.checks);
  // `test-gate <check>` typed by the agent ends up in the project around its folder
  const first = await judgeStop({ ...args, root, elsewhere: !samePath(root, findProjectRoot(cwd)) });
  if (samePath(home, root) || /"(block|deny)"/.test(first.stdout)) return first;
  // the session began in the main checkout and works in a worktree: what changes in the main checkout can be somebody else's
  if (moved?.homeIsMain && hasConfig(root)) return first;
  const second = await judgeStop({ ...args, root: home, elsewhere: true });
  return second.stdout ? second : first;
}

/** For bash and PowerShell; both replace `$name` inside double quotes. @param {string} p */
const quoted = (p) => (/[$`]/.test(p) && !p.includes("'") ? `'${p}'` : `"${p}"`);

/** @param {string} a @param {string} b */
function samePath(a, b) {
  try {
    return a === b || fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return false;
  }
}

/** @param {Parameters<typeof runStopHook>[0] & {root: string, elsewhere: boolean}} args @returns {Promise<{stdout: string, stderr: string}>} */
async function judgeStop({ stdinText, checks, strict, run = false, root, elsewhere, agent = "claude", loadConfig }) {
  const input = normaliseInput(agent, parseInput(stdinText));
  if (input === null) {
    // never block an agent because of input we cannot read
    return { stdout: "", stderr: "test-gate: Stop hook input is not valid JSON; allowing the stop\n" };
  }
  if (input.ended) return { stdout: "", stderr: "" };
  const id = sessionIdOf(input);
  let config;
  try {
    config = loadConfig(root);
  } catch (e) {
    // refused once. With --protect the agent cannot repair the config, so the second time the user has to
    const signature = "broken-config";
    if (strict || readBaseline(root, id)?.strict === true || input.stop_hook_active !== true || readLastBlock(root, id) !== signature) {
      writeLastBlock(root, id, signature, readTold(root, id), readSeen(root, id));
      throw e;
    }
    const open = `test-gate: ${/** @type {Error} */ (e).message}. Nothing can be verified until it is repaired; treat this work as unverified.`;
    return { stdout: AGENTS[agent].tellsUser ? JSON.stringify({ systemMessage: open }) + "\n" : "", stderr: `${open}\n` };
  }
  const wanted = requiredChecks(config, checks);
  const recorded = readBaseline(root, sessionIdOf(input))?.checks || [];
  // a check that existed when the session started was removed: decideStop reports it. One that never existed is a typo in
  // the settings, which the agent cannot satisfy; the user is told. A user-wide hook also runs where nothing is configured
  const names = wanted.filter((n) => Object.hasOwn(config.checks, n) || recorded.includes(n));
  const typos = Object.keys(config.checks).length ? wanted.filter((n) => !names.includes(n)) : [];
  const typo = typos.length ? `test-gate: the gate is told to require ${typos.map((n) => `"${n}"`).join(", ")}, but test-gate.config.json defines no such check (it defines: ${Object.keys(config.checks).join(", ")}). Nothing was verified for it: correct the name in stopGate.checks or in the installed hook (--check=).` : undefined;
  if (typo && !names.length) return { stdout: AGENTS[agent].tellsUser ? JSON.stringify({ systemMessage: typo }) + "\n" : "", stderr: `${typo}\n` };
  if (!names.length && !recorded.length) {
    return { stdout: "", stderr: "test-gate: no checks configured for the Stop gate (use --check=<name> or stopGate.checks); allowing the stop\n" };
  }
  const script = process.argv[1] && /test-gate[^/\\]*\.mjs$/.test(process.argv[1]) ? path.resolve(process.argv[1]) : undefined;
  // Codex can run the agent's commands in a sandbox that cannot see the key; its hooks run outside of it
  const args = { root, config, checks: names, input, strict: strict || config.stopGate?.strict === true, scriptPath: script, elsewhere, allowUnsigned: agent === "codex" };
  let evidence = "";
  const runs = run || config.stopGate?.run === true;
  if (runs) {
    const open = decideStop({ ...args, peek: true });
    for (const { name } of open.pending) {
      const r = await runCheck({ root, config, check: resolveCheck(config, [name]), by: "hook", force: open.forced?.includes(name) });
      if (!r.ok) evidence += `\n\n${name} failed (${r.reason}). Full log: ${r.logPath}\n` + shortEvidence(r);
      else if (r.notProof) evidence += `\n\n${name} passed, but ${r.notProof}`;
    }
  }
  const decision = decideStop({ ...args, runs });
  if (decision.block && evidence) decision.reason += evidence;
  const notice = [typo, decision.notice].filter(Boolean).join(" ");
  const answer = { ...(decision.block ? AGENTS[agent].block(/** @type {string} */ (decision.reason)) : {}), ...(notice && AGENTS[agent].tellsUser ? { systemMessage: notice } : {}) };
  return { stdout: Object.keys(answer).length ? JSON.stringify(answer) + "\n" : "", stderr: "" };
}

/**
 * @param {"project"|"local"|"user"} scope
 * @param {string} root
 * @param {string} [home] only the tests name it
 */
function settingsPath(scope, root, home) {
  if (scope === "user") return path.join(home ? path.join(home, ".claude") : process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json");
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
 * Takes the PROTECT_RULES this tool added out of the settings. A rule the user already had stays; the installed guard
 * command names those (`--had=<numbers>`), because afterwards the two cannot be told apart.
 * @param {any} settings @returns {number[]} the rules that are the user's own
 */
function takeRules(settings) {
  const deny = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny : [];
  const guard = (Array.isArray(settings.hooks?.PreToolUse) ? settings.hooks.PreToolUse : []).flatMap((/** @type {any} */ g) => g.hooks || []).find(isOurs);
  if (!guard) return PROTECT_RULES.flatMap((r, i) => (deny.includes(r) ? [i] : []));
  const had = (guard.command.match(/--had=([\d,]+)/)?.[1] ?? "").split(",").filter(Boolean).map(Number);
  const kept = deny.filter((/** @type {string} */ r) => !PROTECT_RULES.includes(r) || had.includes(PROTECT_RULES.indexOf(r)));
  if (kept.length) settings.permissions.deny = kept;
  else if (settings.permissions) {
    delete settings.permissions.deny;
    if (!Object.keys(settings.permissions).length) delete settings.permissions;
  }
  return had;
}

/**
 * Adds (or updates) the Stop and SessionStart hooks in a Claude Code settings file, keeping every other setting and hook.
 * Idempotent. Refuses to touch a settings file that is not valid JSON. With `protect`, also adds the PROTECT_RULES
 * to `permissions.deny` (never removing a rule that is already there).
 * @param {{scope?: "project"|"local"|"user", root: string, home?: string, checks?: string[], command?: string, strict?: boolean, run?: boolean, protect?: boolean, dryRun?: boolean}} args
 */
export function installClaudeHook({ scope = "project", root, home, checks = [], command = "test-gate", strict = false, run = false, protect = false, dryRun = false }) {
  const file = settingsPath(scope, root, home);
  let settings = {};
  if (fs.existsSync(file)) {
    try {
      settings = readJson(file);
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
  const had = takeRules(settings);
  putHook(settings, "PreToolUse", protect ? `${command} ${GUARD_MARKER}${had.length ? ` --had=${had.join(",")}` : ""}` : null, "Bash|PowerShell");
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
export function uninstallClaudeHook({ scope = "project", root, home }) {
  const file = settingsPath(scope, root, home);
  if (!fs.existsSync(file)) return { file, removed: false };
  let settings;
  try {
    settings = readJson(file);
  } catch {
    throw new Error(`${file} is not valid JSON; fix it first, nothing was changed`);
  }
  const before = JSON.stringify(settings);
  takeRules(settings);
  let removed = JSON.stringify(settings) !== before;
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
  if (removed) {
    if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  }
  return { file, removed };
}

/**
 * The hooks of the Claude Code plugin run in every project of the user. They step back
 *  - where the hooks of `hook install claude` run as well: their options were chosen for this project, and two gates would
 *    answer the same stop twice. A line in a settings file is not enough, because Claude Code may not read that file or the
 *    command may not exist here; those hooks have to have run in this session (`markInstalled`) and still be written down;
 *  - with `needsConfig` (the guard): where no project uses test-gate, so that other projects can be configured freely.
 * The Stop hook itself does not look at the config: deleting it must not switch the gate off.
 * @param {{stdinText: string, cwd: string, home?: string, env?: NodeJS.ProcessEnv, needsConfig?: boolean}} args
 */
export function pluginStepsBack({ stdinText, cwd, home, env = process.env, needsConfig = false }) {
  const input = parseInput(stdinText);
  const root = hookProjectRoot(typeof input?.cwd === "string" && input.cwd ? input.cwd : cwd, env);
  // the agent can stand outside of the project it works on, or at the top of a worktree of it
  const opened = env.CLAUDE_PROJECT_DIR ? findProjectRoot(env.CLAUDE_PROJECT_DIR) : root;
  if (needsConfig && ![root, opened].some((dir) => fs.existsSync(path.join(dir, CONFIG_FILE)))) return true;
  if (![root, opened].some((dir) => isInstalled(dir, sessionIdOf(input)))) return false;
  const files = [...new Set([root, env.CLAUDE_PROJECT_DIR || root])].flatMap((dir) => [settingsPath("project", dir, home), settingsPath("local", dir, home)]);
  return [...files, settingsPath("user", root, home)].some((file) => {
    try {
      return readJson(file).hooks.Stop.some((/** @type {any} */ g) => g.hooks.some(isOurs));
    } catch {
      return false; // no such file, no hooks in it, or not readable
    }
  });
}

/** The plugin keeps its own notes about a session, so that installed hooks with other checks do not mix with them. @param {string} stdinText */
export function asPlugin(stdinText) {
  const input = parseInput(stdinText);
  const id = sessionIdOf(input);
  return id === undefined ? stdinText : JSON.stringify({ ...input, session_id: `${id.slice(0, 70)}.plugin` });
}

// ---- the guard: shell commands that write the gate's own files ----

/** Paths the guard watches: the config, Claude Code's settings, the cache and logs, the baselines and the signing key. */
const GUARDED = [
  // not test-gate.config.test.ts; only such a complete name, because test-gate.config.j* is the config
  /test-gate(\.conf(?!ig\.(?!json)[\w.-]+(?=$|[\s;&|)<>:,]))|\.?\w*\*|\.\w*[?[{])/i,
  // not .claude/skills/** and not .claude/settings-notes.md
  /\.claude[\\/]+(settings(?![\w-])|[\w.-]*[*?[{])/i,
  /\.git[\\/]+(\S*[\\/])?hooks([\\/]+(pre-push|\*)|[\\/]*(?=$|[\s;&|)]))/i,
  /(^|[\s=:>])(\.[\\/])?hooks[\\/]+pre-push(?![\w.-])/i,
  /\.(codex|cursor)[\\/]+(hooks\.json|config\.toml|\S*\*)/i,
  /\.gemini[\\/]+(settings|\S*\*)/i,
  /core\.hookspath/i,
  /\.agent-logs/i,
  /(>|\b(rm|mv|cp|del|tee|sponge|truncate|remove-item|set-content|move-item|copy-item|out-file)\s([^|]*\s)?)\s*(\.[\\/])?last\.json/i,
  /\.test-gate\b/i,
];
/** The project's own files of the gate, for the edit tools: these name the file they write, so words in the path do not count. */
const GATE_FILE = /(^|\/)(test-gate\.config\.json|\.agent-logs\/.+|\.git\/(.+\/)?hooks\/pre-push)$/i;
const SETTINGS_FILE = /^(.*)\/(\.claude\/settings(\.local)?\.json|\.codex\/(hooks\.json|config\.toml)|\.cursor\/hooks\.json|\.gemini\/settings\.json)$/i;
/** Commands of the gate, and of Claude Code, that switch it off or start it over. */
const SWITCHES = [
  /(^|[\\/\s])test-gate(\.mjs|\.cmd)?(?=\s.{0,500}(?<=\s)--force\b)(\s+--\S+)*\s+init\b/i,
  /(^|[\\/\s])test-gate(\.mjs|\.cmd)?(\s+--\S+)*\s+hook(\s+--\S+)*\s+(uninstall|stop|session-start|install\b(?!(\s+--\S+)*\s+git\b))/i,
  /(^|[\\/\s])claude(\.cmd|\.exe)?(\s+\S+){0,8}?\s+plugins?\s+(-\S+\s+){0,8}((disable|uninstall|remove|rm)\s(?=.{0,500}(test-gate|(?<=\s)(--all|-a)(?=\s|$)))|marketplace\s+(remove|rm)\s.{0,500}phanes)/i,
];
/** A command that starts like this only reads. (Anything with a redirect is never read-only.) awk and find can write by themselves. */
const READ_ONLY = new RegExp(
  /^\s*(echo|printf|test\s+[!-]|\[\[?\s|gh\s+(pr|issue|release)\s+(create|comment|edit|view|list|status|checks|diff|review)|cat|type|ls|dir|head|tail|wc|grep|rg|less|more|jq|diff|stat|findstr|git\s+(diff|status|log|show|check-ignore|ls-files|add|commit)|get-content|get-childitem|select-string|test-path|sed\s+-n\s+[\d,$]+p\s|find\b(?!.*\s-(delete|exec|ok|fprint|fls))|g?awk\b(?!.*(QUOTED_WRITE|\bsystem\b|\s-i\b)))/.source.replace("QUOTED_WRITE", QUOTED_WRITE),
  "i",
);
/** A step into a folder. What follows it on the line happens there. */
const STEP = /^\s*(cd|pushd|set-location|sl)\s+/i;
/** What may stand behind a pipe: it reads what comes in and prints. Anything else (Remove-Item, tee, xargs, a shell) can write. */
const FILTER = /^\s*(sort|uniq|cut|tr|sed|awk|column|fold|nl|xxd|od|base64|out-string|select-object|sort-object|measure-object|group-object|format-\w+|convertfrom-json|convertto-json)(\s|$)/i;
/** Adding the logs folder to .gitignore is what the setup asks for. */
const IGNORE_LOGS = /^\s*(echo|printf)\s[^|]*>>\s*(\.\/)?\.gitignore\s*$/i;

/** @param {string} part one command of a line @param {RegExp} hit what it mentions of the gate @param {RegExp} quiet */
function onlyReads(part, hit, quiet) {
  if (IGNORE_LOGS.test(part)) return true;
  if (/>/.test(part.replace(quiet, "")) || /\s--output\b/.test(part)) return false;
  return part.split("|").every((p, i) => READ_ONLY.test(p.trimStart() + " ") || (i > 0 && FILTER.test(p) && !hit.test(p) && !/\s(-\w*i\b|--in-place)/.test(p)));
}

/** @param {string} what */
const refusal = (what) =>
  `test-gate: ${what}. Do not change the gate, its configuration or its results yourself. If the user asked for such a change, tell them plainly and let them make it.`;

/**
 * Is this one of the files that decide what the gate requires here? Settings count for the session's project, the folders
 * above it and the user; a template in `examples/.claude/` is an ordinary file.
 * @param {string} file @param {string | undefined} cwd @param {string} home
 */
function isGateFile(file, cwd, home) {
  const real = (/** @type {string} */ p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const slashes = (/** @type {string} */ p) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const from = path.resolve(cwd || process.cwd());
  const full = slashes(path.resolve(from, file));
  const below = (/** @type {string} */ dir, /** @type {string} */ p) => {
    const rel = path.relative(real(dir), real(p));
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  if (GATE_FILE.test(full) || full.toLowerCase().startsWith(slashes(stateDir()).toLowerCase() + "/")) return true;
  const config = process.env.CLAUDE_CONFIG_DIR;
  if (config && full.toLowerCase() === `${slashes(path.resolve(config))}/settings.json`.toLowerCase()) return true;
  const owner = full.match(SETTINGS_FILE)?.[1];
  if (owner === undefined) return false;
  const dir = owner || "/";
  return below(dir, from) || below(dir, process.env.CLAUDE_PROJECT_DIR || from) || below(dir, home);
}

/**
 * Decides whether a Bash/PowerShell command may run. A command is refused when one of its parts mentions a file of the
 * gate and is not plainly read-only. It is a string check: it stops the honest shortcut (`sed -i`, `node -e` writing the
 * config) that deny rules for the Edit tool cannot see, not a deliberate evasion such as building the path from pieces.
 * @param {any} input PreToolUse hook input @param {string} [home]
 * @returns {{deny: boolean, reason?: string}}
 */
export function guardDecision(input, home = os.homedir()) {
  const tool = input?.tool_name;
  const cmd = input?.tool_input?.command;
  for (const file of input?.edits ?? []) {
    if (isGateFile(file, input.cwd, home)) return { deny: true, reason: refusal(`this edit changes a file that guards the verification (${file})`) };
  }
  if ((tool !== "Bash" && tool !== "PowerShell") || typeof cmd !== "string") return { deny: false };
  // quotes and escapes inside a word are invisible to the shell: test-g""ate is test-gate
  const plain = cmd.replace(/["'`^]/g, "");
  const inClaudeDir = /\.claude\b/.test(plain);
  const inGitDir = /\.git(?![\w.-])/.test(plain);
  const watched = [...GUARDED, ...(inClaudeDir ? [/\bsettings(\.local)?\.json/i] : []), ...(inGitDir ? [/(^|\s)(\.[\\/])?hooks[\\/]+\*/i] : [])];
  const mention = (/** @type {string} */ s) => watched.map((re) => s.match(re)?.[0].trim()).find(Boolean);
  let commands = [plain];
  try {
    commands = commandsIn(cmd, tool === "PowerShell", mention);
  } catch {
    // nested too deeply to be read: judged as one command
  }
  // git accepts a long option by its first letters
  if (/\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*\s--no-ver(i|if|ify)?(?![\w-])/.test(plain)) {
    return { deny: true, reason: "test-gate: git push --no-verify skips the verification gate. Run the required checks instead, or tell the user plainly why the push should go out without them." };
  }
  // throwing output away or joining the two streams writes no file
  const quiet = /\d?>>?\s*(\/dev\/null|\$null)(?=$|[\s;|&)])|\d>&\d/gi;
  /** the watched folder the command line has stepped into, or stands in already */
  let inside = typeof input.cwd === "string" ? (input.cwd.match(/\.agent-logs(?=$|[\\/])/i)?.[0] ?? "") : "";
  for (const part of commands) {
    if (part.split("|").some((p) => SWITCHES.some((re) => re.test(p)) && !/\s--dry-run\b/.test(p) && !READ_ONLY.test(p.trimStart() + " "))) {
      return { deny: true, reason: refusal(`this command switches the verification off or starts it over (${part.trim().slice(0, 80)})`) };
    }
    const hit = watched.find((re) => re.test(part));
    if (STEP.test(part) && !/[>|]/.test(part)) {
      if (hit) inside = mention(part) ?? "";
      else if (/^(\.\.|[-\\/~]|[a-z]:)/i.test(part.replace(STEP, ""))) inside = "";
      continue;
    }
    if (!hit && !inside) continue;
    if (onlyReads(part, hit ?? /(?!)/, quiet)) continue;
    return {
      deny: true,
      reason: refusal(`this command touches a file that guards the verification (${mention(part) ?? inside})`),
    };
  }
  return { deny: false };
}

/**
 * Notes what a tool call may change (see work.mjs), for the plugin, in projects that use test-gate or did when the session began.
 * @param {{stdinText: string, cwd: string, env?: NodeJS.ProcessEnv}} args
 */
export function noteWork({ stdinText, cwd, env = process.env }) {
  const input = normaliseInput("claude", parseInput(asPlugin(stdinText)));
  if (!input || typeof input !== "object") return;
  const at = typeof input.cwd === "string" && input.cwd ? input.cwd : cwd;
  const roots = [hookProjectRoot(at, env), ...(env.CLAUDE_PROJECT_DIR ? [findProjectRoot(env.CLAUDE_PROJECT_DIR)] : [])];
  if (roots.some((dir) => fs.existsSync(path.join(dir, CONFIG_FILE)) || readBaseline(dir, sessionIdOf(input)))) noteCall({ ...input, cwd: at });
}

/** The PostToolUse hook of the plugin: the call has returned. @param {{stdinText: string}} args */
export function noteReturn({ stdinText }) {
  const input = parseInput(asPlugin(stdinText));
  if (input && typeof input === "object") noteEnd(input);
}

/**
 * The PreToolUse hook: stdin JSON in, a documented permissionDecision out. Unreadable input never blocks anything.
 * @param {{stdinText: string, agent?: string, home?: string}} args
 * @returns {{stdout: string, stderr: string}}
 */
export function runGuardHook({ stdinText, agent = "claude", home }) {
  const input = normaliseInput(agent, parseInput(stdinText));
  if (input === null) return { stdout: "", stderr: "test-gate: PreToolUse hook input is not valid JSON; allowing\n" };
  const d = guardDecision(input, home);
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
  // git starts the hook at the top of the repository: name the project when it is a folder below
  const prefix = execFileSync("git", ["rev-parse", "--show-prefix"], { cwd: root, encoding: "utf8" }).trim().replace(/\/$/, "");
  const folder = prefix.replace(/[\\"$`]/g, "\\$&");
  if (fs.existsSync(file) && !fs.readFileSync(file, "utf8").includes(GIT_MARKER) && !force) {
    throw new Error(`${file} already exists and is not ours (use --force to replace it)`);
  }
  const old = fs.existsSync(file) && !force ? fs.readFileSync(file, "utf8") : "";
  const oldFolder = old.match(/ --cwd="(.*)"$/m)?.[1] ?? "";
  if (old.includes(GIT_MARKER) && oldFolder !== folder) throw new Error(`${file} already guards ${oldFolder ? `"${oldFolder}"` : "the top folder of this repository"}; a repository has one pre-push hook (use --force to guard this folder instead)`);
  const arg = `${checks.length ? ` --check=${checks.join(",")}` : ""}${folder ? ` --cwd="${folder}"` : ""}`;
  const script = `#!/bin/sh\n# ${GIT_MARKER}\nexec ${command} hook pre-push${arg}\n`;
  const changed = !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== script;
  if (!dryRun && changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, script, { mode: 0o755 });
  }
  return { file, changed, dryRun };
}

/** The pre-push hook of this tool that guards the project, or null. @param {string} root @returns {string | null} */
export function gitGateFile(root) {
  try {
    const file = path.join(gitHooksDir(root), "pre-push");
    return fs.readFileSync(file, "utf8").includes(GIT_MARKER) ? file : null;
  } catch {
    return null;
  }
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
 * A pass belongs to the files on disk, so what goes out has to be exactly that: a file that was never committed would be
 * missing for everybody else.
 * @param {{root: string, config: import("./config.mjs").Config, checks: string[], refs?: string}} args
 *   `refs`: what git tells the hook on stdin, one line per ref: local ref, local commit, remote ref, remote commit.
 * @returns {{ok: boolean, stderr: string}}
 */
export function runPrePush({ root, config, checks, refs = "" }) {
  const pushed = refs.split("\n").map((l) => l.trim().split(/\s+/)).filter((r) => r.length === 4);
  const sent = pushed.filter(([, commit]) => !/^0+$/.test(commit));
  // only removing branches: no code goes out
  if (pushed.length && !sent.length) return { ok: true, stderr: "" };
  const names = requiredChecks(config, checks);
  if (!names.length) return { ok: true, stderr: "test-gate: no checks configured for the pre-push gate (use --check=<name> or stopGate.checks); allowing the push\n" };
  const bad = [];
  /** @type {string[]} */
  const forced = [];
  for (const name of names) {
    let status;
    if (!Object.hasOwn(config.checks, name)) {
      bad.push(`${name} (not defined in test-gate.config.json)`);
      continue;
    }
    try {
      status = checkStatus({ root, config, check: resolveCheck(config, [name]), whole: true });
    } catch (e) {
      bad.push(`${name} (${/** @type {Error} */ (e).message})`);
      continue;
    }
    if (!status.valid) bad.push(`${name} (${status.reason})`);
    if (!status.valid && status.reason?.endsWith("--force")) forced.push(name);
  }
  if (!bad.length) {
    const branches = sent.filter(([, , ref]) => /^refs\/(heads|for)\//.test(ref));
    const open = branches.length ? (uncommitted(root, config) ?? []) : [];
    if (open.length) return { ok: false, stderr: `test-gate: push refused. The checks passed with files that are not in the commit: ${open.slice(0, 10).join(", ")}${open.length > 10 ? ` and ${open.length - 10} more` : ""}. Commit them, or put them away (git stash -u, .gitignore) and run the checks again.\n` };
    const other = branches.filter(([, commit]) => !sameContent(root, commit, "HEAD"));
    if (other.length) return { ok: false, stderr: `test-gate: push refused. ${other.map(([ref]) => ref.replace(/^refs\/(heads|for)\//, "")).join(", ")} is not what is checked out here, so nothing says that its checks pass. Check it out, run the checks, then push it.\n` };
    return { ok: true, stderr: "" };
  }
  return { ok: false, stderr: `test-gate: push refused, no valid verification for the current tree: ${bad.join(", ")}. Run: ${names.map((n) => `test-gate ${word(n)}${forced.includes(n) ? " --force" : ""}`).join(" ; ")}\n` };
}
