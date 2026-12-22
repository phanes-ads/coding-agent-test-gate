import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { guardDecision, installClaudeHook } from "../src/hook.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

const dirs = [];
const project = (opts) => {
  const d = makeProject(opts);
  dirs.push(d);
  return d;
};
after(() => dirs.forEach(cleanup));

const bash = (command, tool_name = "Bash") => ({ tool_name, tool_input: { command } });

test("guard: shell commands that write the gate's files are denied", () => {
  const bad = [
    `node -e "require('fs').writeFileSync('agent-verify.config.json','{}')"`,
    `sed -i 's/npm test/true/' agent-verify.config.json`,
    `echo {} > agent-verify.config.json`,
    `rm -rf .agent-logs`,
    `python -c "open('.claude/settings.json','w').write('{}')"`,
    `cp /tmp/x .claude/settings.local.json`,
    `echo '{}' > .agent-logs/last.json`,
    `rm -rf ~/.agent-verify`,
    `cat agent-verify.config.json | tee other.json`,
    `ls && rm agent-verify.config.json`,
  ];
  for (const c of bad) assert.equal(guardDecision(bash(c)).deny, true, c);
  assert.equal(guardDecision(bash(`Set-Content agent-verify.config.json "{}"`, "PowerShell")).deny, true);
  assert.equal(guardDecision(bash(`Remove-Item -Recurse .agent-logs`, "PowerShell")).deny, true);
});

test("guard: reading is fine, so is everything that does not touch the gate", () => {
  const good = [
    "cat agent-verify.config.json",
    "git diff agent-verify.config.json",
    "grep unit agent-verify.config.json",
    "ls .agent-logs",
    "tail -n 20 .agent-logs/last.json",
    "agent-verify unit",
    "node bin/agent-verify.mjs unit --cwd=.",
    "npm test && git status",
    "git add -A && git commit -m x",
    "echo hello > notes.txt",
  ];
  for (const c of good) assert.equal(guardDecision(bash(c)).deny, false, c);
  assert.equal(guardDecision({ tool_name: "Read", tool_input: { file_path: "agent-verify.config.json" } }).deny, false, "other tools are not its business");
  assert.equal(guardDecision({}).deny, false);
  assert.equal(guardDecision(null).deny, false);
});

test("guard CLI: prints the documented PreToolUse deny, and nothing for an allowed command or unreadable input", () => {
  const d = project();
  const deny = runCli(d, ["hook", "guard"], JSON.stringify(bash("rm -rf .agent-logs")));
  assert.equal(deny.status, 0);
  const out = JSON.parse(deny.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /agent-verify/);
  assert.equal(runCli(d, ["hook", "guard"], JSON.stringify(bash("ls"))).stdout, "");
  const junk = runCli(d, ["hook", "guard"], "not json");
  assert.equal(junk.status, 0);
  assert.equal(junk.stdout, "");
});

test("install --protect also installs the guard on Bash and PowerShell; without --protect it is removed again", () => {
  const d = project();
  installClaudeHook({ scope: "project", root: d, protect: true });
  const file = path.join(d, ".claude", "settings.json");
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  const group = s.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command.includes("hook guard")));
  assert.equal(group.matcher, "Bash|PowerShell");
  installClaudeHook({ scope: "project", root: d, protect: true });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse.length, 1, "idempotent");
  installClaudeHook({ scope: "project", root: d, protect: false });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse, undefined);
});

test("uninstall removes the guard too and keeps other PreToolUse hooks", () => {
  const d = project();
  const file = path.join(d, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "my-linter" }] }] } }));
  installClaudeHook({ scope: "project", root: d, protect: true });
  runCli(d, ["hook", "uninstall", "claude"]);
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(s.hooks.PreToolUse, [{ matcher: "Write", hooks: [{ type: "command", command: "my-linter" }] }]);
});

test("the install result tells the user to start a NEW session", () => {
  const d = project();
  assert.match(installClaudeHook({ scope: "project", root: d }).note, /NEW Claude Code session/);
});

// ---- the git pre-push gate ----

const cfg = JSON.stringify({ checks: { unit: { cmd: "node pass.mjs" } }, stopGate: { checks: ["unit"] } });

test("git pre-push: refused without a PASS for the current tree, allowed with one, refused again after an edit", () => {
  const d = project({ files: { "agent-verify.config.json": cfg } });
  const r = runCli(d, ["hook", "install", "git"]);
  assert.equal(r.status, 0, r.stderr);
  const hook = path.join(d, ".git", "hooks", "pre-push");
  assert.match(fs.readFileSync(hook, "utf8"), /agent-verify managed pre-push gate/);
  const no = runCli(d, ["hook", "pre-push"]);
  assert.equal(no.status, 1);
  assert.match(no.stderr, /push refused.*unit \(no cached result\)/);
  runCli(d, ["unit"]);
  assert.equal(runCli(d, ["hook", "pre-push"]).status, 0);
  fs.appendFileSync(path.join(d, "pass.mjs"), "// edit\n");
  assert.equal(runCli(d, ["hook", "pre-push"]).status, 1);
});

test("git pre-push: an existing foreign hook is never overwritten without --force; uninstall removes only ours", () => {
  const d = project({ files: { "agent-verify.config.json": cfg } });
  const hook = path.join(d, ".git", "hooks", "pre-push");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\necho mine\n");
  const refused = runCli(d, ["hook", "install", "git"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /not ours/);
  assert.equal(fs.readFileSync(hook, "utf8"), "#!/bin/sh\necho mine\n");
  assert.equal(runCli(d, ["hook", "uninstall", "git"]).json.removed, false);
  runCli(d, ["hook", "install", "git", "--force"]);
  assert.equal(runCli(d, ["hook", "uninstall", "git"]).json.removed, true);
  assert.equal(fs.existsSync(hook), false);
});

test("git pre-push: --dry-run writes nothing, a non-git folder is a clear error, no configured checks allows", () => {
  const d = project({ files: { "agent-verify.config.json": cfg } });
  runCli(d, ["hook", "install", "git", "--dry-run"]);
  assert.equal(fs.existsSync(path.join(d, ".git", "hooks", "pre-push")), false);
  const plain = project({ git: false });
  const r = runCli(plain, ["hook", "install", "git"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not a git repository/);
  const empty = project();
  const ok = runCli(empty, ["hook", "pre-push"]);
  assert.equal(ok.status, 0);
  assert.match(ok.stderr, /no checks configured/);
});

test("git pre-push: the generated script really runs and blocks a real push", async () => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  const d = project({ files: { "agent-verify.config.json": cfg } });
  const remote = project({ git: false });
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: d });
  const node = process.execPath.replace(/\\/g, "/");
  const bin = path.resolve("bin", "agent-verify.mjs").replace(/\\/g, "/");
  runCli(d, ["hook", "install", "git", `--command="${node}" "${bin}"`]);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const push = () => spawnSync("git", ["push", "origin", "HEAD:refs/heads/main"], { cwd: d, encoding: "utf8", env });
  const blocked = push();
  assert.notEqual(blocked.status, 0, blocked.stderr);
  assert.match(blocked.stderr, /push refused/);
  runCli(d, ["unit"]);
  assert.equal(push().status, 0);
});
