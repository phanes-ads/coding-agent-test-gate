import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installClaudeHook } from "../src/hook.mjs";

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = (file) => JSON.parse(fs.readFileSync(path.join(repo, file), "utf8"));
const hooks = json("hooks/hooks.json").hooks;

/** A project with a change that nobody verified, and a home folder of its own. */
function project(t, { config = true } = {}) {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tg plugin-")));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(top, "my project");
  const home = path.join(top, "home");
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  if (config) fs.writeFileSync(path.join(root, "test-gate.config.json"), JSON.stringify({ checks: { unit: { cmd: "node -e 0" } } }));
  fs.writeFileSync(path.join(root, "a.js"), "1\n");
  return { root, home, env: { ...process.env, HOME: home, USERPROFILE: home, TEST_GATE_STATE_DIR: path.join(top, "state"), CLAUDE_PROJECT_DIR: root } };
}

/** Starts the plugin's hooks for an event exactly as hooks.json says: no shell, one argument per item. */
function fire(p, event, input = {}) {
  const outs = [];
  for (const group of hooks[event]) {
    if (group.matcher && !new RegExp(`^(${group.matcher})$`).test(input.tool_name)) continue;
    for (const h of group.hooks) {
      const args = h.args.map((a) => a.replaceAll("${CLAUDE_PLUGIN_ROOT}", repo));
      const r = spawnSync(h.command, args, { cwd: p.root, env: p.env, encoding: "utf8", input: JSON.stringify({ session_id: "s", cwd: p.root, hook_event_name: event, ...input }) });
      assert.equal(r.status, 0, r.stderr);
      outs.push(r.stdout);
    }
  }
  return outs.join("");
}

const change = (p) => fs.writeFileSync(path.join(p.root, "a.js"), "2\n");
const denied = (out) => out !== "" && JSON.parse(out).hookSpecificOutput.permissionDecision === "deny";

test("plugin: the marketplace of this repository offers the plugin of this repository", () => {
  const plugin = json(".claude-plugin/plugin.json");
  const [entry] = json(".claude-plugin/marketplace.json").plugins;
  assert.equal(entry.name, plugin.name);
  assert.equal(entry.source, "./");
  // without a version every commit is an update; a forgotten number would keep users on the old code
  assert.equal(plugin.version, undefined);
  assert.equal(entry.version, undefined);
  const { files } = json("package.json");
  for (const part of [".claude-plugin", "hooks"]) assert.ok(files.includes(part), part);
});

test("plugin: unverified code is sent back, verified code is not", (t) => {
  const p = project(t);
  fire(p, "SessionStart", { source: "startup" });
  change(p);
  const out = JSON.parse(fire(p, "Stop"));
  assert.equal(out.decision, "block");
  assert.match(out.reason, /no valid verification: unit/);
  const r = spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "unit"], { cwd: p.root, env: p.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fire(p, "Stop"), "");
});

test("plugin: a project without a config is left alone", (t) => {
  const p = project(t, { config: false });
  fire(p, "SessionStart", { source: "startup" });
  change(p);
  assert.equal(fire(p, "Stop"), "");
  assert.equal(fire(p, "PreToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(p.root, ".claude", "settings.json") } }), "");
  assert.equal(fire(p, "PreToolUse", { tool_name: "Bash", tool_input: { command: "echo {} > .claude/settings.json" } }), "");
});

test("plugin: the gate's files are protected from the edit tools and from the shell", (t) => {
  const p = project(t);
  const file = (name) => ({ file_path: path.join(p.root, name) });
  for (const tool_name of ["Edit", "Write"]) {
    assert.ok(denied(fire(p, "PreToolUse", { tool_name, tool_input: file("test-gate.config.json") })), tool_name);
    assert.ok(denied(fire(p, "PreToolUse", { tool_name, tool_input: file(".claude/settings.json") })), tool_name);
    assert.equal(fire(p, "PreToolUse", { tool_name, tool_input: file("a.js") }), "", tool_name);
  }
  assert.ok(denied(fire(p, "PreToolUse", { tool_name: "Bash", tool_input: { command: "echo {} > test-gate.config.json" } })));
  // the command the gate itself tells the agent to run, from the folder where Claude Code keeps plugins
  const own = 'node "C:/Users/me/.claude/plugins/cache/phanes/coding-agent-test-gate/59309e727232/bin/test-gate.mjs" unit';
  assert.equal(fire(p, "PreToolUse", { tool_name: "Bash", tool_input: { command: own } }), "");
});

test("plugin: init can name the checks the agent has to pass", (t) => {
  const p = project(t, { config: false });
  fs.writeFileSync(path.join(p.root, "package.json"), JSON.stringify({ scripts: { test: "node -e 0", build: "node -e 0" } }));
  const init = (...args) => spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "init", ...args], { cwd: p.root, env: p.env, encoding: "utf8" });
  assert.match(init("--check=unti").stderr, /"unti" not defined/);
  assert.ok(!fs.existsSync(path.join(p.root, "test-gate.config.json")));
  assert.equal(init("--check=unit").status, 0);
  const config = JSON.parse(fs.readFileSync(path.join(p.root, "test-gate.config.json"), "utf8"));
  assert.deepEqual(Object.keys(config.checks), ["unit", "build"]);
  assert.deepEqual(config.stopGate, { checks: ["unit"] });
});

test("plugin: deleting the config does not switch the gate off", (t) => {
  const p = project(t);
  fire(p, "SessionStart", { source: "startup" });
  change(p);
  fs.rmSync(path.join(p.root, "test-gate.config.json"));
  assert.equal(JSON.parse(fire(p, "Stop")).decision, "block");
});

for (const scope of ["project", "local", "user"]) {
  test(`plugin: steps back where the hooks are installed as well (${scope})`, (t) => {
    const p = project(t);
    installClaudeHook({ scope, root: p.root, home: p.home, checks: ["unit"] });
    fire(p, "SessionStart", { source: "startup" });
    change(p);
    assert.equal(fire(p, "Stop"), "");
    // --protect was not asked for there
    assert.equal(fire(p, "PreToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(p.root, "test-gate.config.json") } }), "");
  });
}

test("plugin: `test-gate` works as a bare command in the agent's shell", () => {
  // on Windows the bash that comes with git, which Claude Code uses too; the first one on the PATH can be the one of WSL
  const git = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim();
  const bash = process.platform === "win32" ? path.join(git, "../../../bin/bash.exe") : "bash";
  const text = fs.readFileSync(path.join(repo, "bin/test-gate"), "utf8");
  assert.match(text, /^#!\/bin\/sh\n/);
  assert.ok(!text.includes("\r"));
  const r = spawnSync("git", ["ls-files", "-s", "bin/test-gate"], { cwd: repo, encoding: "utf8" });
  if (r.status === 0 && r.stdout) assert.match(r.stdout, /^100755 /);
  const env = { ...process.env, PLUGIN_BIN: path.join(repo, "bin") };
  const run = spawnSync(bash, ["-c", 'cd "$PLUGIN_BIN" && PATH="$PWD:$PATH" && cd / && test-gate --version'], { env, encoding: "utf8" });
  assert.equal(run.stdout.trim(), json("package.json").version, run.stderr);
});
