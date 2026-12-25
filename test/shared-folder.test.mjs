import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shellKind } from "../src/work.mjs";

// Two sessions of the Claude Code plugin in one folder. Every hook runs as hooks.json says.
const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const hooks = JSON.parse(fs.readFileSync(path.join(repo, "hooks/hooks.json"), "utf8")).hooks;
const GOOD = `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { n } from "./a.mjs";\ntest("n", () => assert.equal(typeof n, "number"));\n`;

function project(t, stopGate = {}) {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tg-shared-")));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(top, "p");
  const home = path.join(top, "home");
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  const put = (name, text) => fs.writeFileSync(path.join(root, name), text);
  put("test-gate.config.json", JSON.stringify({ checks: { unit: { cmd: "node --test --test-reporter=spec" } }, stopGate: { checks: ["unit"], ...stopGate } }));
  put("a.mjs", "export const n = 1;\n");
  put("b.mjs", "export const b = 1;\n");
  put("a.test.mjs", GOOD);
  put(".gitignore", ".agent-logs/\n");
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEST_GATE_STATE_DIR: path.join(top, "state"), CLAUDE_PROJECT_DIR: root, CLAUDE_CONFIG_DIR: "" };
  delete env.NODE_TEST_CONTEXT;
  const fire = (id, event, input = {}) => {
    const outs = [];
    for (const g of hooks[event]) {
      if (g.matcher && !new RegExp(g.matcher).test(input.tool_name)) continue;
      for (const h of g.hooks) {
        const r = spawnSync(h.command, h.args.map((a) => a.replaceAll("${CLAUDE_PLUGIN_ROOT}", repo)), { cwd: root, env, encoding: "utf8", input: JSON.stringify({ session_id: id, cwd: root, hook_event_name: event, ...input }) });
        assert.equal(r.status, 0, r.stderr);
        outs.push(r.stdout);
      }
    }
    return outs.join("");
  };
  const tool = (id, tool_name, tool_input) => fire(id, "PreToolUse", { tool_name, tool_input });
  return {
    root, put, git, tool, top,
    start: (id) => fire(id, "SessionStart", { source: "startup" }),
    edit: (id, name, text) => (assert.equal(tool(id, "Edit", { file_path: path.join(root, name) }), ""), put(name, text)),
    bash: (id, command, more = {}) => tool(id, "Bash", { command, ...more }),
    unit: (id) => (tool(id, "Bash", { command: "test-gate unit" }), spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "unit"], { cwd: root, env, encoding: "utf8" }).status),
    stop: (id, active = false) => JSON.parse(fire(id, "Stop", { stop_hook_active: active }) || "null"),
  };
}
const two = (p) => (p.start("A"), p.start("B"));

test("shared folder: a session that only read is not held for the work of another one, and says so once", (t) => {
  const p = project(t);
  two(p);
  p.bash("A", "git status && cat a.mjs | head -5");
  p.tool("A", "Read", { file_path: path.join(p.root, "a.mjs") });
  p.edit("B", "b.mjs", "export const b = 2;\n");
  const out = p.stop("A");
  assert.deepEqual(Object.keys(out), ["systemMessage"]);
  assert.match(out.systemMessage, /this session changed nothing here[^]*edited b\.mjs: the folder as it is now is unverified/);
  assert.equal(p.stop("A"), null, "said once");
  assert.equal(p.stop("B").decision, "block", "the session that changed it is held");
});

test("shared folder: the same in strict mode", (t) => {
  const p = project(t, { strict: true });
  two(p);
  p.edit("B", "b.mjs", "export const b = 2;\n");
  assert.equal(p.stop("A").decision, undefined);
  assert.equal(p.stop("B").decision, "block");
});

test("shared folder: a change that no session is known to have made holds the session, as before", (t) => {
  const p = project(t);
  two(p);
  p.put("b.mjs", "export const b = 2;\n");
  assert.equal(p.stop("A").decision, "block");
});

for (const [what, act] of [
  ["a shell command that can write", (p) => p.bash("A", "node build.js")],
  ["an MCP tool", (p) => p.tool("A", "mcp__files__write", { path: "b.mjs" })],
  ["a subagent", (p) => p.tool("A", "Agent", { prompt: "x" })],
  ["an edit", (p) => p.edit("A", "a.mjs", "export const n = 2;\n")],
]) {
  test(`shared folder: a session with ${what} is held`, (t) => {
    const p = project(t);
    two(p);
    act(p);
    p.edit("B", "b.mjs", "export const b = 2;\n");
    const out = p.stop("A");
    assert.equal(out.decision, "block");
    assert.match(out.reason, /Another session works in this folder as well and edited b\.mjs: what you did not change is not yours to repair or undo/);
  });
}

test("shared folder: an edit outside of the project does not count as a change of it", (t) => {
  const p = project(t);
  two(p);
  p.tool("A", "Write", { file_path: path.join(p.top, "note.txt") });
  p.edit("B", "b.mjs", "export const b = 2;\n");
  assert.equal(p.stop("A").decision, undefined);
});

test("shared folder: a pass still counts for the session when another one breaks the code afterwards", (t) => {
  const p = project(t);
  two(p);
  p.edit("A", "b.mjs", "export const b = 2;\n");
  assert.equal(p.unit("A"), 0);
  p.edit("B", "a.mjs", "export const n = 'x';\n");
  assert.equal(p.unit("B"), 1, "the red run of the other session does not erase the pass");
  const out = p.stop("A");
  assert.deepEqual(Object.keys(out), ["systemMessage"]);
  assert.match(out.systemMessage, /unit passed on the work of this session\. Another session [^]*edited a\.mjs after that: the folder as it is now is unverified/);
  assert.equal(p.stop("B").decision, "block");
});

test("shared folder: a skill that was read before the pass does not spoil it, one that was read later does", (t) => {
  const p = project(t);
  two(p);
  p.edit("A", "a.mjs", "export const n = 2;\n");
  p.tool("A", "Skill", { skill: "x" });
  assert.equal(p.unit("A"), 0);
  p.edit("B", "b.mjs", "export const b = 2;\n");
  const out = p.stop("A");
  assert.equal(out.decision, undefined, out.reason);
  assert.match(out.systemMessage, /unit passed on the work of this session/);
  p.tool("A", "Skill", { skill: "x" });
  p.edit("B", "b.mjs", "export const b = 3;\n");
  assert.equal(p.stop("A").decision, "block");
});

test("shared folder: in strict mode a pass counts for the current state only", (t) => {
  const p = project(t, { strict: true });
  two(p);
  p.edit("A", "b.mjs", "export const b = 2;\n");
  assert.equal(p.unit("A"), 0);
  p.edit("B", "a.mjs", "export const n = 'x';\n");
  assert.equal(p.stop("A").decision, "block");
});

test("shared folder: own work after the pass needs a new pass", (t) => {
  for (const act of [(p) => p.edit("A", "b.mjs", "export const b = 3;\n"), (p) => p.bash("A", "sed -i s/2/3/ b.mjs")]) {
    const p = project(t);
    two(p);
    p.edit("A", "b.mjs", "export const b = 2;\n");
    assert.equal(p.unit("A"), 0);
    act(p);
    p.edit("B", "a.mjs", "export const n = 2;\n");
    assert.equal(p.stop("A").decision, "block");
  }
});

test("shared folder: an edit that was noted before the pass and written after it needs a new pass", (t) => {
  const p = project(t);
  two(p);
  p.edit("A", "b.mjs", "export const b = 2;\n");
  assert.equal(p.unit("A"), 0);
  p.put("b.mjs", "export const b = 3;\n");
  p.edit("B", "a.mjs", "export const n = 2;\n");
  assert.equal(p.stop("A").decision, "block");
});

test("shared folder: something left running in the background can still write", (t) => {
  const p = project(t);
  two(p);
  p.bash("A", "node watch.js", { run_in_background: true });
  p.edit("A", "b.mjs", "export const b = 2;\n");
  assert.equal(p.unit("A"), 0);
  p.edit("B", "a.mjs", "export const n = 2;\n");
  assert.equal(p.stop("A").decision, "block");
});

test("shared folder: a commit after the pass keeps it, unless shell commands wrote files that a commit hook could change", (t) => {
  for (const shell of [false, true]) {
    const p = project(t);
    two(p);
    p.edit("A", "b.mjs", "export const b = 2;\n");
    if (shell) p.bash("A", "node gen.js");
    assert.equal(p.unit("A"), 0);
    p.bash("A", 'git add b.mjs && git commit -m "b"');
    p.git("commit", "-q", "-am", "b");
    p.edit("B", "a.mjs", "export const n = 2;\n");
    assert.equal(p.stop("A").decision, shell ? "block" : undefined);
  }
});

test("shared folder: tests that fail because of the other session do not hold this one for ever, and the user learns why", (t) => {
  const p = project(t);
  two(p);
  p.edit("B", "a.mjs", "export const n = 'x';\n");
  p.edit("A", "b.mjs", "export const b = 2;\n");
  assert.equal(p.stop("A").decision, "block");
  assert.equal(p.unit("A"), 1);
  const out = p.stop("A", true);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /Treat this work as unverified\. Another session [^]*edited a\.mjs: the failures can come from there/);
});

test("shared folder: weakened tests of the other session are not blamed on this one without a word", (t) => {
  const p = project(t);
  two(p);
  p.edit("A", "b.mjs", "export const b = 2;\n");
  p.edit("B", "a.test.mjs", GOOD.replace(`assert.equal(typeof n, "number")`, "{}"));
  assert.equal(p.unit("A"), 0);
  assert.match(p.stop("A").systemMessage, /Another session [^]*edited a\.test\.mjs, so this can be its change/);
});

test("shared folder: what a session did before the other one began does not excuse it", (t) => {
  const p = project(t);
  p.start("B");
  p.edit("B", "b.mjs", "export const b = 2;\n");
  p.start("A");
  p.put("a.mjs", "export const n = 2;\n");
  assert.equal(p.stop("A").decision, "block");
});

test("shared folder: a baseline that came late proves nothing", (t) => {
  const p = project(t);
  p.start("B");
  p.edit("B", "b.mjs", "export const b = 2;\n");
  // the hooks were not there when A began, so A may have written before
  const r = p.stop("A");
  assert.equal(r.decision, "block");
});

test("shared folder: unreadable notes excuse nobody", (t) => {
  const p = project(t);
  two(p);
  p.edit("B", "b.mjs", "export const b = 2;\n");
  const dir = path.join(p.top, "state", "baselines");
  fs.writeFileSync(path.join(dir, "work-A.plugin.jsonl"), "{half");
  assert.ok(fs.existsSync(path.join(dir, "work-B.plugin.jsonl")));
  assert.equal(p.stop("A").decision, "block");
});

test("shared folder: what a shell command does at most", () => {
  const kinds = {
    read: ["ls -la", "git status", "git -C /x log --oneline -5 | head", "cat a 2>/dev/null; echo done", "cd src && grep -rn x . 2>&1 | sort | wc -l", "find . -name '*.js'", 'echo "a > b"', "sed -n 1,20p a.js", "node --version", "git branch --show-current"],
    run: ["test-gate unit", "test-gate --status unit", 'node "C:/x/bin/test-gate.mjs" unit --force', "cd web && test-gate unit; git status"],
    commit: ["git add -A && git commit -m 'x'", "git commit -m \"$(cat <<'EOF'\nfix > it\nEOF\n)\"", "test-gate unit && git commit -am x"],
    write: ["echo x > a", "cat a | tee b", "sed -i s/a/b/ x", "sed -n '1w out' x", "npm test", "node x.js", "git checkout .", "git stash", "git branch -D x", "git diff --output=x", "find . -delete", "find . -exec rm {} +", "sort -o a a", "rm a", "echo $(rm a)", "cat <(rm a)", "test-gate 'npm run fix'", "test-gate init", "test-gate ./fix.sh", "ls; touch a", "ls & rm a", "X=1 node a", "eval 'rm a'", "xargs rm < list", "git log | sh", "awk 'BEGIN{system(\"rm a\")}'", "cat <<EOF | sh\nrm a\nEOF", "git add . > x"],
  };
  for (const [kind, list] of Object.entries(kinds)) for (const c of list) assert.equal(shellKind(c, false), kind, c);
  for (const c of ["Get-Content a | Select-Object -First 5", "Get-ChildItem src", "test-path a 2>$null"]) assert.equal(shellKind(c, true), "read", c);
  for (const c of ["Set-Content a x", "Get-ChildItem | ForEach-Object { rm $_ }", "[IO.File]::WriteAllText('a','b')", "gc a | Out-File b", 'echo "$([IO.File]::Delete(1))"', "Get-Content a > b"]) assert.equal(shellKind(c, true), "write", c);
});
