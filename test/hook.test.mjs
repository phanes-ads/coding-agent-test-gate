import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installClaudeHook, uninstallClaudeHook } from "../src/hook.mjs";
import { execFileSync } from "node:child_process";
import { baselinePath } from "../src/baseline.mjs";
import { makeProject, cleanup, runCli, letsGo } from "./helpers.mjs";

const dirs = [];
const track = (d) => (dirs.push(d), d);
const project = (opts = {}) => track(makeProject(opts));
after(() => dirs.forEach(cleanup));

const CONFIG = (cmd = "node pass.mjs") => JSON.stringify({ checks: { unit: { cmd } } });
const withConfig = (cmd, extra = {}) => project({ files: { "agent-verify.config.json": CONFIG(cmd), ...extra } });
const STOP = JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false });
const stop = (d, extra = [], input = STOP) => runCli(d, ["hook", "stop", "--check=unit", ...extra], input);
const edit = (d) => fs.appendFileSync(path.join(d, "pass.mjs"), "// edit\n");

test("clean tree and never run: nothing to verify, the agent may stop", () => {
  const d = withConfig();
  const r = stop(d);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("dirty tree and never verified: blocked, with the exact command to run", () => {
  const d = withConfig();
  edit(d);
  const r = stop(d);
  assert.equal(r.status, 0, "the decision travels as JSON, the exit code stays 0");
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /agent-verify(\.mjs")? unit/);
  assert.match(out.reason, /no cached result/);
});

test("the reason also names the exact script, for agents that have no agent-verify on their PATH", () => {
  const d = withConfig();
  edit(d);
  const out = JSON.parse(stop(d).stdout);
  assert.match(out.reason, /Run: `(agent-verify|node "[^`]*agent-verify\.mjs") unit`\. /);
  assert.doesNotMatch(out.reason, /not found/, "a second way to run it was used as `a || b`");
  assert.ok(!out.reason.includes("\\"), "forward slashes, safe to paste into any shell");
});

test("a valid PASS for the current tree lets the agent stop", () => {
  const d = withConfig();
  edit(d);
  runCli(d, ["unit"]);
  assert.equal(stop(d).stdout, "");
});

test("editing after the PASS blocks again (a claim is not proof, the tree is)", () => {
  const d = withConfig();
  runCli(d, ["unit"]);
  edit(d);
  const out = JSON.parse(stop(d).stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /tree changed since the run/);
});

test("a failed last run blocks, even on an unchanged tree", () => {
  const d = withConfig("node fail.mjs");
  runCli(d, ["unit"]);
  const out = JSON.parse(stop(d).stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /last run failed/);
});

test("stop_hook_active: yields on the SAME reason as the last block, never with --strict", () => {
  const d = withConfig();
  edit(d);
  assert.equal(JSON.parse(stop(d).stdout).decision, "block");
  const active = JSON.stringify({ hook_event_name: "Stop", stop_hook_active: true });
  letsGo(stop(d, [], active).stdout);
  assert.equal(JSON.parse(stop(d, ["--strict"], active).stdout).decision, "block");
});

test("stop_hook_active with no earlier block is judged like any other stop", () => {
  const d = withConfig();
  edit(d);
  const active = JSON.stringify({ hook_event_name: "Stop", stop_hook_active: true });
  assert.equal(JSON.parse(stop(d, [], active).stdout).decision, "block");
});

test("input that is not JSON never blocks the agent", () => {
  const d = withConfig();
  edit(d);
  const r = stop(d, [], "{ not json");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /not valid JSON/);
});

test("without any configured check the gate allows and says why", () => {
  const d = project();
  const r = runCli(d, ["hook", "stop"], STOP);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /no checks configured/);
});

test("checks come from stopGate.checks in the config when --check is absent", () => {
  const d = project({
    files: { "agent-verify.config.json": JSON.stringify({ checks: { unit: { cmd: "node pass.mjs" } }, stopGate: { checks: ["unit"] } }) },
  });
  edit(d);
  const out = JSON.parse(runCli(d, ["hook", "stop"], STOP).stdout);
  assert.equal(out.decision, "block");
});

test("the project directory is taken from the cwd Claude Code sends", () => {
  const d = withConfig();
  edit(d);
  const elsewhere = project({ git: false });
  const out = JSON.parse(runCli(elsewhere, ["hook", "stop", "--check=unit"], JSON.stringify({ cwd: d })).stdout);
  assert.equal(out.decision, "block");
});

test("outside git: allowed before the first run, blocked after an edit that follows a PASS", () => {
  const d = withConfig("node pass.mjs");
  const plain = project({ git: false, files: { "agent-verify.config.json": CONFIG() } });
  assert.equal(stop(plain).stdout, "");
  runCli(plain, ["unit"]);
  assert.equal(stop(plain).stdout, "");
  edit(plain);
  assert.equal(JSON.parse(stop(plain).stdout).decision, "block");
  assert.ok(d);
});

// ---- session baseline: committed work and rewritten checks ----

const START = JSON.stringify({ hook_event_name: "SessionStart", source: "startup" });
const startSession = (d, source = "startup") =>
  runCli(d, ["hook", "session-start", "--check=unit"], JSON.stringify({ hook_event_name: "SessionStart", source }));
const git = (d, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: d, stdio: "ignore" });
const commitAll = (d) => (git(d, "add", "-A"), git(d, "commit", "-q", "-m", "work"));
const setCmd = (d, cmd) => fs.writeFileSync(path.join(d, "agent-verify.config.json"), CONFIG(cmd));

test("session-start prints nothing (its stdout would land in the model's context) and writes the baseline", () => {
  const d = withConfig();
  const r = runCli(d, ["hook", "session-start", "--check=unit"], START);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  const b = JSON.parse(fs.readFileSync(baselinePath(d), "utf8"));
  assert.match(b.treeHash, /^[0-9a-f]{64}$/);
  assert.equal(b.defs.unit.cmd, "node pass.mjs");
});

test("THE HOLE: unverified code that was committed in the session is still blocked", () => {
  const d = withConfig();
  startSession(d);
  edit(d);
  commitAll(d);
  const out = JSON.parse(stop(d).stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /changed in this session/);
});

test("the same committed work passes once the check passed for it", () => {
  const d = withConfig();
  startSession(d);
  edit(d);
  commitAll(d);
  runCli(d, ["unit"]);
  assert.equal(stop(d).stdout, "");
});

test("a session that changed nothing is never blocked, even if the tree was already dirty at the start", () => {
  const d = withConfig();
  edit(d);
  startSession(d);
  assert.equal(stop(d).stdout, "");
});

test("a failed run on code the agent did not touch is not blamed on this session", () => {
  const d = withConfig("node fail.mjs");
  runCli(d, ["unit"]);
  startSession(d);
  assert.equal(stop(d).stdout, "");
});

test("TAMPER: rewriting a required check to something that always passes is blocked, even with a PASS", () => {
  const d = withConfig();
  startSession(d);
  edit(d);
  setCmd(d, "node -e 0");
  runCli(d, ["unit"]);
  const out = JSON.parse(stop(d).stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /required check was rewritten/);
  assert.match(out.reason, /"node pass\.mjs"/);
  assert.match(out.reason, /"node -e 0"/);
});

test("restoring the original definition clears the tamper block", () => {
  const d = withConfig();
  startSession(d);
  setCmd(d, "node -e 0");
  assert.equal(JSON.parse(stop(d).stdout).decision, "block");
  setCmd(d, "node pass.mjs");
  assert.equal(stop(d).stdout, "");
});

test("weakening expectSummary counts as a rewrite", () => {
  const d = project({ files: { "agent-verify.config.json": JSON.stringify({ checks: { unit: { cmd: "node pass.mjs", expectSummary: "^ALL TESTS OK$" } } }) } });
  startSession(d);
  fs.writeFileSync(path.join(d, "agent-verify.config.json"), JSON.stringify({ checks: { unit: { cmd: "node pass.mjs" } } }));
  assert.equal(JSON.parse(stop(d).stdout).decision, "block");
});

test("tamper block follows stop_hook_active: lets go on the same reason, holds with --strict", () => {
  const d = withConfig();
  startSession(d);
  setCmd(d, "node -e 0");
  assert.equal(JSON.parse(stop(d).stdout).decision, "block");
  const active = JSON.stringify({ stop_hook_active: true });
  letsGo(stop(d, [], active).stdout);
  assert.equal(JSON.parse(stop(d, ["--strict"], active).stdout).decision, "block");
});

test("resume and compact keep the baseline, startup and clear replace it", () => {
  const d = withConfig();
  startSession(d);
  const file = baselinePath(d);
  const first = JSON.parse(fs.readFileSync(file, "utf8"));
  edit(d);
  startSession(d, "resume");
  startSession(d, "compact");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).treeHash, first.treeHash);
  startSession(d, "clear");
  assert.notEqual(JSON.parse(fs.readFileSync(file, "utf8")).treeHash, first.treeHash);
});

test("without any baseline the gate keeps its old rule", () => {
  const d = withConfig();
  edit(d);
  commitAll(d);
  assert.equal(stop(d).stdout, "", "no baseline, clean tree: nothing to go on");
});

test("session-start with unreadable input or no checks writes nothing and never fails", () => {
  const d = project({ git: false });
  assert.equal(runCli(d, ["hook", "session-start"], "{ broken").status, 0);
  assert.equal(runCli(d, ["hook", "session-start"], START).status, 0);
  assert.equal(fs.existsSync(baselinePath(d)), false);
});

// ---- installer ----

test("install writes a Stop hook with the documented shape", () => {
  const root = track(fs.mkdtempSync(path.join(os.tmpdir(), "av-inst-")));
  const r = installClaudeHook({ scope: "project", root, checks: ["unit", "lint"] });
  assert.equal(r.changed, true);
  const s = JSON.parse(fs.readFileSync(path.join(root, ".claude", "settings.json"), "utf8"));
  assert.equal(s.hooks.Stop.length, 1);
  assert.equal("matcher" in s.hooks.Stop[0], false, "Stop has no matcher");
  const h = s.hooks.Stop[0].hooks[0];
  assert.equal(h.type, "command");
  assert.equal(h.command, "agent-verify hook stop --check=unit,lint");
  assert.equal(h.timeout, 60);
  const start = s.hooks.SessionStart[0].hooks[0];
  assert.equal(start.command, "agent-verify hook session-start --check=unit,lint");
  assert.equal(start.type, "command");
});

test("install is idempotent and replaces only its own entry", () => {
  const root = track(fs.mkdtempSync(path.join(os.tmpdir(), "av-inst-")));
  const file = path.join(root, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }], PostToolUse: [{ matcher: "Edit", hooks: [] }] } }),
  );
  installClaudeHook({ scope: "project", root, checks: ["unit"] });
  const first = fs.readFileSync(file, "utf8");
  const again = installClaudeHook({ scope: "project", root, checks: ["unit"] });
  assert.equal(again.changed, false);
  assert.equal(fs.readFileSync(file, "utf8"), first);
  installClaudeHook({ scope: "project", root, checks: ["unit", "lint"] });
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.model, "x");
  assert.ok(s.hooks.PostToolUse, "other hooks stay");
  const cmds = s.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command));
  assert.deepEqual(cmds.sort(), ["agent-verify hook stop --check=unit,lint", "echo mine"].sort());
  assert.equal(s.hooks.SessionStart.length, 1, "re-installing never duplicates the SessionStart hook");
});

test("scopes: local and user write to their own files", () => {
  const root = track(fs.mkdtempSync(path.join(os.tmpdir(), "av-inst-")));
  const home = track(fs.mkdtempSync(path.join(os.tmpdir(), "av-home-")));
  assert.equal(installClaudeHook({ scope: "local", root, home }).file, path.join(root, ".claude", "settings.local.json"));
  assert.equal(installClaudeHook({ scope: "user", root, home }).file, path.join(home, ".claude", "settings.json"));
  assert.ok(fs.existsSync(path.join(home, ".claude", "settings.json")));
});

test("--dry-run writes nothing", () => {
  const root = track(fs.mkdtempSync(path.join(os.tmpdir(), "av-inst-")));
  const r = installClaudeHook({ scope: "project", root, dryRun: true });
  assert.equal(r.dryRun, true);
  assert.equal(fs.existsSync(path.join(root, ".claude")), false);
});

test("a settings file that is not valid JSON is never overwritten", () => {
  const root = track(fs.mkdtempSync(path.join(os.tmpdir(), "av-inst-")));
  const file = path.join(root, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ broken");
  assert.throws(() => installClaudeHook({ scope: "project", root }), /not valid JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ broken");
});

test("uninstall removes only the agent-verify hook", () => {
  const root = track(fs.mkdtempSync(path.join(os.tmpdir(), "av-inst-")));
  const file = path.join(root, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } }));
  installClaudeHook({ scope: "project", root, checks: ["unit"] });
  assert.equal(uninstallClaudeHook({ scope: "project", root }).removed, true);
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(s.hooks.Stop, [{ hooks: [{ type: "command", command: "echo mine" }] }]);
  assert.equal(uninstallClaudeHook({ scope: "project", root }).removed, false);
});

test("uninstall of the only hook leaves no empty hooks block; a missing file is fine", () => {
  const root = track(fs.mkdtempSync(path.join(os.tmpdir(), "av-inst-")));
  assert.equal(uninstallClaudeHook({ scope: "project", root }).removed, false);
  installClaudeHook({ scope: "project", root });
  uninstallClaudeHook({ scope: "project", root });
  const s = JSON.parse(fs.readFileSync(path.join(root, ".claude", "settings.json"), "utf8"));
  assert.equal("hooks" in s, false);
});

test("CLI: hook install claude --dry-run prints what it would do", () => {
  const d = project({ git: false });
  const r = runCli(d, ["hook", "install", "claude", "--check=unit", "--dry-run"]);
  assert.equal(r.status, 0);
  assert.equal(r.json.command, "agent-verify hook stop --check=unit");
  assert.equal(r.json.dryRun, true);
  assert.equal(fs.existsSync(path.join(d, ".claude")), false);
});

test("CLI: an invalid scope is a usage error", () => {
  const d = project({ git: false });
  assert.equal(runCli(d, ["hook", "install", "claude", "--scope=nope"]).status, 2);
});

test("a project reached through a link has the same baseline (found on macOS, where /var is a link)", () => {
  const d = withConfig();
  const link = d + "-link";
  fs.symlinkSync(d, link, "junction");
  try {
    assert.equal(baselinePath(link), baselinePath(d));
    runCli(d, ["hook", "session-start", "--check=unit"], JSON.stringify({ cwd: link, source: "startup" }));
    edit(d);
    commitAll(d);
    assert.equal(JSON.parse(runCli(d, ["hook", "stop", "--check=unit"], JSON.stringify({ cwd: d })).stdout).decision, "block");
  } finally {
    fs.unlinkSync(link);
  }
});
