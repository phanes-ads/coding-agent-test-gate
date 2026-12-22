import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installClaudeHook, uninstallClaudeHook } from "../src/hook.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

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
  assert.match(out.reason, /agent-verify unit/);
  assert.match(out.reason, /no cached result/);
});

test("the reason also names the exact script, for agents that have no agent-verify on their PATH", () => {
  const d = withConfig();
  edit(d);
  const out = JSON.parse(stop(d).stdout);
  assert.match(out.reason, /If "agent-verify" is not found, run it as: node ".*agent-verify\.mjs" <check>/);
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

test("stop_hook_active: allowed by default, still blocked with --strict", () => {
  const d = withConfig();
  edit(d);
  const active = JSON.stringify({ hook_event_name: "Stop", stop_hook_active: true });
  assert.equal(stop(d, [], active).stdout, "");
  assert.equal(JSON.parse(stop(d, ["--strict"], active).stdout).decision, "block");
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
