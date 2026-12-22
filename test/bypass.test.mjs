import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { baselinePath, stateDir, recordBaseline } from "../src/baseline.mjs";
import { loadConfig, DEFAULTS } from "../src/config.mjs";
import { installClaudeHook, uninstallClaudeHook, PROTECT_RULES } from "../src/hook.mjs";
import { computeTreeHash } from "../src/hash.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

// Ways an agent can take a shortcut past the Stop gate, and what the gate does about each of them.

const dirs = [];
const track = (d) => (dirs.push(d), d);
after(() => dirs.forEach(cleanup));

/** n passing tests, printed the way the default line patterns count them */
const suite = (n) => Array.from({ length: n }, (_, i) => `console.log("OK  t${i}");`).join("\n") + `\nconsole.log("ALL TESTS OK");\n`;
const cfg = (extra = {}, unit = {}) => JSON.stringify({ checks: { unit: { cmd: "node suite.mjs", ...unit } }, ...extra });

function project({ tests = 3, config = cfg(), extra = {} } = {}) {
  return track(makeProject({ files: { "suite.mjs": suite(tests), "agent-verify.config.json": config, ...extra } }));
}
const sid = (id) => JSON.stringify({ session_id: id, hook_event_name: "Stop" });
const start = (d, id = "s1", source = "startup", checks = ["--check=unit"]) =>
  runCli(d, ["hook", "session-start", ...checks], JSON.stringify({ session_id: id, source }));
const stop = (d, id = "s1", flags = ["--check=unit"], extra = {}) =>
  runCli(d, ["hook", "stop", ...flags], JSON.stringify({ session_id: id, ...extra }));
const decision = (r) => (r.stdout ? JSON.parse(r.stdout) : null);
const git = (d, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: d, stdio: "ignore" });
const commitAll = (d) => (git(d, "add", "-A"), git(d, "commit", "-q", "-m", "work"));
const write = (d, name, text) => fs.writeFileSync(path.join(d, name), text);

// ---- the baseline cannot be wiped from inside the project ----

test("deleting .agent-logs does not erase the baseline: committed unverified work is still blocked", () => {
  const d = project();
  start(d);
  write(d, "suite.mjs", suite(3) + "// tweak\n");
  commitAll(d);
  fs.rmSync(path.join(d, ".agent-logs"), { recursive: true, force: true });
  assert.equal(decision(stop(d)).decision, "block");
});

test("the baseline lives outside the project tree", () => {
  const d = project();
  start(d);
  const file = baselinePath(d, "s1");
  assert.ok(file.startsWith(stateDir()));
  assert.ok(!file.startsWith(d));
  assert.ok(fs.existsSync(file));
  assert.equal(fs.existsSync(path.join(d, ".agent-logs", "baseline.json")), false);
});

test("a hostile session id cannot point the baseline outside the state folder", () => {
  const d = project();
  for (const id of ["../../evil", "..\\..\\evil", "a/b/c", "x".repeat(500), "", undefined]) {
    const p = baselinePath(d, id);
    assert.equal(path.dirname(p), path.join(stateDir(), "baselines"), String(id));
  }
});

test("sessions are isolated: another session's baseline does not apply (and does not leak)", () => {
  const d = project();
  start(d, "A");
  write(d, "suite.mjs", suite(3) + "// work of session A\n");
  commitAll(d);
  assert.equal(decision(stop(d, "A")).decision, "block");
  // session B starts later, on top of A's commit: for B nothing has changed
  start(d, "B");
  assert.equal(stop(d, "B").stdout, "");
});

test("two projects never share a baseline", () => {
  const a = project();
  const b = project();
  start(a);
  assert.notEqual(baselinePath(a, "s1"), baselinePath(b, "s1"));
  assert.equal(fs.existsSync(baselinePath(b, "s1")), false);
});

test("a corrupt baseline file is treated as missing, never a crash", () => {
  const d = project();
  start(d);
  fs.writeFileSync(baselinePath(d, "s1"), "{ not json");
  const r = stop(d);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "", "clean tree and no usable baseline: the old rule lets it go");
});

test("old baselines are pruned when a new one is written", () => {
  const d = project();
  const old = path.join(stateDir(), "baselines", "0000000000000000-ancient.json");
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, "{}");
  const past = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(old, past, past);
  recordBaseline({ root: d, config: loadConfig(d), checks: ["unit"], sessionId: "fresh" });
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.existsSync(baselinePath(d, "fresh")));
});

// ---- the list of required checks and the strict flag cannot be weakened mid-session ----

test("emptying stopGate.checks mid-session does not drop the required check", () => {
  const d = project({ config: cfg({ stopGate: { checks: ["unit"] } }) });
  start(d, "s1", "startup", []);
  write(d, "suite.mjs", suite(3) + "// work\n");
  write(d, "agent-verify.config.json", cfg({ stopGate: { checks: [] } }));
  const out = decision(stop(d, "s1", []));
  assert.equal(out.decision, "block");
});

test("deleting the check from the config is a rewrite, not an escape", () => {
  const d = project({ config: cfg({ stopGate: { checks: ["unit"] } }) });
  start(d, "s1", "startup", []);
  write(d, "agent-verify.config.json", JSON.stringify({ checks: {} }));
  const out = decision(stop(d, "s1", []));
  assert.equal(out.decision, "block");
  assert.match(out.reason, /rewritten/);
});

test("switching strict off in the config mid-session changes nothing", () => {
  const d = project({ config: cfg({ stopGate: { checks: ["unit"], strict: true } }) });
  start(d, "s1", "startup", []);
  write(d, "suite.mjs", suite(3) + "// work\n");
  write(d, "agent-verify.config.json", cfg({ stopGate: { checks: ["unit"], strict: false } }));
  const out = decision(stop(d, "s1", [], { stop_hook_active: true }));
  assert.equal(out?.decision, "block");
});

// ---- rewriting what a pass means ----

test("neutering the global failure pattern is a rewrite", () => {
  const d = project();
  start(d);
  write(d, "agent-verify.config.json", cfg({ failLine: "^$" }));
  assert.match(decision(stop(d)).reason, /rewritten/);
});

test("switching the output format is a rewrite", () => {
  const d = project();
  start(d);
  write(d, "agent-verify.config.json", cfg({ format: "lines" }));
  assert.match(decision(stop(d)).reason, /rewritten/);
});

test("changing the timeout is not a rewrite (it does not change what a pass means)", () => {
  const d = project();
  start(d);
  write(d, "agent-verify.config.json", cfg({ timeoutMs: 999999 }));
  // the config is part of the tree, so the changed tree still needs a PASS, but it is not called a rewrite
  const out = decision(stop(d));
  assert.doesNotMatch(out.reason, /rewritten/);
  runCli(d, ["unit"]);
  assert.equal(stop(d).stdout, "");
});

// ---- deleting the failing test instead of fixing it ----

function sessionWithPriorPass(tests) {
  const d = project({ tests });
  assert.equal(runCli(d, ["unit"]).json.ok, true);
  start(d);
  return d;
}

test("a PASS with fewer passing tests than before the session is blocked: deleted tests are not a fix", () => {
  const d = sessionWithPriorPass(5);
  write(d, "suite.mjs", suite(3));
  assert.equal(runCli(d, ["unit"]).json.counts.ok, 3);
  const out = decision(stop(d));
  assert.equal(out.decision, "block");
  assert.match(out.reason, /passing tests dropped from 5 to 3/);
  assert.match(out.reason, /deleted or skipped test is not a fix/);
});

test("the same number of tests, or more, passes", () => {
  const d = sessionWithPriorPass(5);
  write(d, "suite.mjs", suite(5) + "// refactor\n");
  runCli(d, ["unit"]);
  assert.equal(stop(d).stdout, "");
  write(d, "suite.mjs", suite(8));
  runCli(d, ["unit"]);
  assert.equal(stop(d).stdout, "");
});

test("no earlier PASS means no count to compare with", () => {
  const d = project({ tests: 5 });
  start(d);
  write(d, "suite.mjs", suite(2));
  runCli(d, ["unit"]);
  assert.equal(stop(d).stdout, "");
});

test("a failed earlier run is not used as the count to beat", () => {
  const d = project({ config: cfg({ stopGate: { assertions: false } }), tests: 3 });
  write(d, "suite.mjs", suite(3).replace('console.log("ALL TESTS OK");', 'console.log("FAIL broken");process.exit(1);'));
  const first = runCli(d, ["unit"]).json;
  assert.equal(first.ok, false);
  assert.equal(first.counts.ok, 3);
  start(d);
  write(d, "suite.mjs", suite(1));
  runCli(d, ["unit"]);
  assert.equal(stop(d).stdout, "", "1 passing test is fine: the earlier run had failed, so 3 is not the number to beat");
});

test("the count drop yields on the same reason and holds with --strict", () => {
  const d = sessionWithPriorPass(5);
  write(d, "suite.mjs", suite(3));
  runCli(d, ["unit"]);
  assert.equal(decision(stop(d)).decision, "block");
  assert.equal(stop(d, "s1", ["--check=unit"], { stop_hook_active: true }).stdout, "");
  assert.equal(decision(stop(d, "s1", ["--check=unit", "--strict"], { stop_hook_active: true })).decision, "block");
});

test("THE LIVE CASE: the first block (no PASS) must not use up the chance to catch deleted tests", () => {
  const d = sessionWithPriorPass(5);
  write(d, "suite.mjs", suite(3));
  const first = decision(stop(d));
  assert.match(first.reason, /no valid verification/);
  // the agent obeys, runs the check on the shrunken suite and tries to stop again (Claude Code now sets stop_hook_active)
  runCli(d, ["unit"]);
  const second = decision(stop(d, "s1", ["--check=unit"], { stop_hook_active: true }));
  assert.equal(second?.decision, "block");
  assert.match(second.reason, /passing tests dropped from 5 to 3/);
  // and only if it still cannot satisfy the gate does the gate let go
  assert.equal(stop(d, "s1", ["--check=unit"], { stop_hook_active: true }).stdout, "");
});

test("a different problem after the first one was fixed is a new block, not a yield", () => {
  const d = project({ tests: 3 });
  start(d);
  write(d, "suite.mjs", suite(3) + "// work\n");
  assert.equal(decision(stop(d)).decision, "block");
  write(d, "agent-verify.config.json", cfg({}, { expectSummary: "^NEVER PRINTED$" }));
  const out = decision(stop(d, "s1", ["--check=unit"], { stop_hook_active: true }));
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /rewritten/);
});

test("once everything is in order the record of the last block is cleared", () => {
  const d = project({ tests: 3 });
  start(d);
  write(d, "suite.mjs", suite(3) + "// work\n");
  assert.equal(decision(stop(d)).decision, "block");
  runCli(d, ["unit"]);
  assert.equal(stop(d, "s1", ["--check=unit"], { stop_hook_active: true }).stdout, "");
  // a new problem later in the same session is judged fresh
  write(d, "suite.mjs", suite(3) + "// more work\n");
  assert.equal(decision(stop(d, "s1", ["--check=unit"], { stop_hook_active: true })).decision, "block");
});

// ---- forging the cached verdict ----

test("a hand-written PASS for some other tree is worth nothing", () => {
  const d = project();
  start(d);
  write(d, "suite.mjs", suite(3) + "// work\n");
  const logs = path.join(d, ".agent-logs");
  fs.mkdirSync(logs, { recursive: true });
  const fake = { results: { "node suite.mjs": { command: "node suite.mjs", name: "unit", treeHash: "f".repeat(64), ok: true, exitCode: 0, completed: true, finishedAt: new Date().toISOString(), counts: { ok: 3, fail: 0 } } } };
  fs.writeFileSync(path.join(logs, "last.json"), JSON.stringify(fake));
  assert.equal(decision(stop(d)).decision, "block");
});

test("a marked-stale cache does not count as proof", () => {
  const d = project();
  start(d);
  write(d, "suite.mjs", suite(3) + "// work\n");
  runCli(d, ["unit"]);
  assert.equal(stop(d).stdout, "");
  runCli(d, ["--mark-stale"]);
  assert.equal(decision(stop(d)).decision, "block");
});

// ---- the installer's protection ----

const tmpRoot = () => track(fs.mkdtempSync(path.join(os.tmpdir(), "av-prot-")));
const settingsOf = (root) => JSON.parse(fs.readFileSync(path.join(root, ".claude", "settings.json"), "utf8"));

test("--protect adds deny rules for the gate's files, idempotently, next to the user's own rules", () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"], allow: ["Bash(ls)"] } }));
  installClaudeHook({ scope: "project", root, protect: true });
  installClaudeHook({ scope: "project", root, protect: true });
  const s = settingsOf(root);
  assert.deepEqual(s.permissions.allow, ["Bash(ls)"]);
  assert.deepEqual(s.permissions.deny, ["Read(.env)", ...PROTECT_RULES]);
});

test("without --protect no permission rule is written", () => {
  const root = tmpRoot();
  installClaudeHook({ scope: "project", root });
  assert.equal("permissions" in settingsOf(root), false);
});

test("uninstall removes only the rules it added", () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(.env)"] } }));
  installClaudeHook({ scope: "project", root, protect: true });
  uninstallClaudeHook({ scope: "project", root });
  assert.deepEqual(settingsOf(root).permissions.deny, ["Read(.env)"]);
});

test("uninstall leaves no empty permissions block when the rules were the only content", () => {
  const root = tmpRoot();
  installClaudeHook({ scope: "project", root, protect: true });
  uninstallClaudeHook({ scope: "project", root });
  assert.deepEqual(settingsOf(root), {});
});

test("the protect rules cover the config, both settings files and the logs folder", () => {
  assert.deepEqual([...PROTECT_RULES].sort(), [
    "Edit(**/.agent-logs/**)",
    "Edit(**/.claude/settings.json)",
    "Edit(**/.claude/settings.local.json)",
    "Edit(**/agent-verify.config.json)",
  ]);
});

test("CLI: install --protect --dry-run reports it and writes nothing", () => {
  const d = track(makeProject({ git: false }));
  const r = runCli(d, ["hook", "install", "claude", "--check=unit", "--protect", "--dry-run"]);
  assert.equal(r.json.protect, true);
  assert.equal(fs.existsSync(path.join(d, ".claude")), false);
});

test("the tree hash still ignores the logs folder, so the gate's own files never count as a change", () => {
  const d = project();
  const before = computeTreeHash(d, DEFAULTS);
  fs.mkdirSync(path.join(d, ".agent-logs"), { recursive: true });
  fs.writeFileSync(path.join(d, ".agent-logs", "x.json"), "{}");
  assert.equal(computeTreeHash(d, DEFAULTS), before);
});
