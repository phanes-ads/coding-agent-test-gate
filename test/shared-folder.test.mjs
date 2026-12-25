import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closingCheck, foldersOf, shellKind } from "../src/work.mjs";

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
  let calls = 0;
  // before() leaves the call open, tool() is one that has returned
  const before = (id, tool_name, tool_input) => {
    const tool_use_id = `call${++calls}`;
    return { out: fire(id, "PreToolUse", { tool_name, tool_input, tool_use_id }), end: (tool_response = {}, event = "PostToolUse") => fire(id, event, { tool_name, tool_input, tool_use_id, tool_response }) };
  };
  const tool = (id, tool_name, tool_input) => {
    const c = before(id, tool_name, tool_input);
    assert.equal(c.end(), "");
    return c.out;
  };
  return {
    root, put, git, tool, before, top, env,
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
  assert.match(out.systemMessage, /unit passed, and this session changed nothing after that\. Another session [^]*edited a\.mjs: the folder as it is now is unverified/);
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
  assert.match(out.systemMessage, /unit passed, and this session changed nothing after that/);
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

test("shared folder: a commit after the pass keeps it, also when shell commands ran before the pass", (t) => {
  for (const shell of [false, true]) {
    const p = project(t);
    two(p);
    p.edit("A", "b.mjs", "export const b = 2;\n");
    if (shell) p.bash("A", "node gen.js");
    assert.equal(p.unit("A"), 0);
    p.bash("A", 'git add b.mjs && git commit -m "b"');
    p.git("commit", "-q", "-am", "b");
    p.edit("B", "a.mjs", "export const n = 2;\n");
    assert.equal(p.stop("A").decision, undefined);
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
    read: ["ls -la", "test-gate --status unit", "git status", "git -C /x log --oneline -5 | head", "cat a 2>/dev/null; echo done", "cd src && grep -rn x . 2>&1 | sort | wc -l", "find . -name '*.js'", 'echo "a > b"', "sed -n 1,20p a.js", "node --version", "git branch --show-current", "git log --oneline -3", "sort a | head"],
    run: ["test-gate unit", 'node "C:/x/bin/test-gate.mjs" unit --force', "cd web && test-gate unit; git status", "test-gate unit --cwd=../b", 'node "C:/Users/Jan (x86) Kowalski/p/bin/test-gate.mjs" unit --cwd="C:/my app" 2>&1 | tail -3', 'node "C:\\Users\\Jan Kowalski\\bin\\test-gate.mjs" unit'],
    commit: ["git add -A && git commit -m 'x'", "git commit -m \"$(cat <<'EOF'\nfix > it\nEOF\n)\"", "test-gate unit && git commit -am x"],
    push: ["git push", "git add -A && git commit -m x && git push -u origin HEAD 2>&1 | tail -2", "git push && git commit -am x"],
    write: ["echo x > a", "cat a | tee b", "sed -i s/a/b/ x", "sed -n '1w out' x", "npm test", "node x.js", "git checkout .", "git stash", "git branch -D x", "git diff --output=x", "find . -delete", "find . -exec rm {} +", "sort -o a a", "rm a", "echo $(rm a)", "cat <(rm a)", "test-gate 'npm run fix'", "test-gate init", "test-gate ./fix.sh", "ls; touch a", "ls & rm a", "X=1 node a", "eval 'rm a'", "xargs rm < list", "git log | sh", "awk 'BEGIN{system(\"rm a\")}'", "cat <<EOF | sh\nrm a\nEOF", "git add . > x", "cat a # let's see\nsed -i 's/a/b/' a", "echo $'it\\'s'; rm a; echo 'x'", "sed -n 1,5p -i a", "tree -o a", "git diff --outp=a", "sort --outpu=a a", "echo x >&2a", "git push --exec=./x ../b", "git push --e=./x ../b", "git push ext::x", "git push --receive-pack=./x ../b", "git push > a", 'echo "node "; rm a; "/test-gate.mjs" unit', 'node "x y/fix.mjs" unit', 'node "$(rm a)/test-gate.mjs" unit', 'node "a b/test-gate.mjs" unit; rm a'],
  };
  for (const [kind, list] of Object.entries(kinds)) for (const c of list) assert.equal(shellKind(c, false), kind, c);
  for (const c of ["Get-Content a | Select-Object -First 5", "Get-ChildItem src", "test-path a 2>$null"]) assert.equal(shellKind(c, true), "read", c);
  for (const c of ["Set-Content a x", "Get-ChildItem | ForEach-Object { rm $_ }", "[IO.File]::WriteAllText('a','b')", "gc a | Out-File b", "Write-Output (Get-Item a).Delete()", "Write-Output $x.Delete()", 'echo "$([IO.File]::Delete(1))"', "Get-Content a > b"]) assert.equal(shellKind(c, true), "write", c);
});

// what an independent review found
const GOOD_END = { interrupted: false, backgroundTaskId: undefined };
const allowed = (out) => (assert.equal(out?.decision, undefined, out?.reason), out);
const blocked = (out) => assert.equal(out?.decision, "block", JSON.stringify(out));

test("shared folder: a command that was still running when the checks passed can have written later", (t) => {
  const p = project(t);
  two(p);
  const slow = p.before("A", "Bash", { command: "node gen.js" });
  assert.equal(p.unit("B"), 0);
  p.put("a.mjs", 'export const n = "x";\n');
  p.edit("B", "b.mjs", "export const b = 2;\n");
  blocked(p.stop("A"));
  slow.end(GOOD_END);
  blocked(p.stop("A"));
});

test("shared folder: a command that had returned before the checks passed is fine, also a failed one", (t) => {
  const p = project(t);
  two(p);
  p.before("A", "Bash", { command: "node gen.js" }).end(GOOD_END);
  p.before("A", "Bash", { command: "node gen.js" }).end(GOOD_END, "PostToolUseFailure");
  p.put("a.mjs", "export const n = 3;\n");
  assert.equal(p.unit("A"), 0);
  p.edit("B", "b.mjs", "export const b = 2;\n");
  assert.match(allowed(p.stop("A")).systemMessage, /unit passed/);
});

test("shared folder: a command that was moved to the background has not returned", (t) => {
  const p = project(t);
  two(p);
  p.before("A", "Bash", { command: "node gen.js" }).end({ backgroundTaskId: "b1" });
  p.put("a.mjs", "export const n = 3;\n");
  assert.equal(p.unit("A"), 0);
  p.edit("B", "b.mjs", "export const b = 2;\n");
  blocked(p.stop("A"));
});

test("shared folder: a file outside of the project that the checks depend on counts as a change", (t) => {
  const p = project(t);
  fs.writeFileSync(path.join(p.top, "lock.json"), "1");
  p.put("test-gate.config.json", JSON.stringify({ checks: { unit: { cmd: "node --test --test-reporter=spec" } }, hashFiles: ["../lock.json"] }));
  two(p);
  p.edit("A", "../lock.json", "2");
  p.edit("B", "b.mjs", "export const b = 2;\n");
  blocked(p.stop("A"));
});

test("shared folder: a check that rewrote files after the pass is not forgotten when it runs again", (t) => {
  const p = project(t);
  p.put("fmt.mjs", 'import fs from "node:fs";\nif (!fs.readFileSync("a.mjs", "utf8").includes("\'x\'")) fs.writeFileSync("a.mjs", "export const n = \'x\';\\n");\n');
  p.put("test-gate.config.json", JSON.stringify({ checks: { unit: { cmd: "node --test --test-reporter=spec" }, fmt: { cmd: "node fmt.mjs" } }, stopGate: { checks: ["unit"] } }));
  two(p);
  p.edit("A", "b.mjs", "export const b = 2;\n");
  assert.equal(p.unit("A"), 0);
  for (let i = 0; i < 2; i++) {
    p.bash("A", "test-gate fmt");
    spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "fmt"], { cwd: p.root, env: p.env });
  }
  p.edit("B", "c.mjs", "1;\n");
  blocked(p.stop("A"));
});

test("shared folder: test-gate with a word that is no check here is a command like any other", (t) => {
  const p = project(t);
  two(p);
  p.edit("A", "b.mjs", "export const b = 2;\n");
  assert.equal(p.unit("A"), 0);
  p.bash("A", "test-gate make");
  p.edit("B", "a.mjs", "export const n = 2;\n");
  blocked(p.stop("A"));
});

test("shared folder: a commit after the pass does not keep it where a commit hook can write files", (t) => {
  const p = project(t);
  fs.writeFileSync(path.join(p.root, ".git", "hooks", "post-rewrite"), "#!/bin/sh\n");
  two(p);
  p.edit("A", "b.mjs", "export const b = 2;\n");
  assert.equal(p.unit("A"), 0);
  p.bash("A", "git commit -am x");
  p.edit("B", "a.mjs", "export const n = 2;\n");
  blocked(p.stop("A"));
});

test("shared folder: write and test in one command, when it ends with the check", (t) => {
  const p = project(t);
  two(p);
  const command = "printf x > a.mjs && test-gate unit";
  const run = () => spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "unit"], { cwd: p.root, env: p.env }).status;
  const one = p.before("A", "Bash", { command });
  p.put("a.mjs", "export const n = 2;\n");
  assert.equal(run(), 0);
  one.end(GOOD_END);
  p.edit("B", "b.mjs", "export const b = 2;\n");
  assert.match(allowed(p.stop("A")).systemMessage, /unit passed/);
  // the pass inside of the command is somebody else's: what it wrote afterwards failed
  const next = p.before("A", "Bash", { command });
  assert.equal(run(), 0);
  p.put("a.mjs", 'export const n = "x";\n');
  assert.equal(run(), 1);
  next.end(GOOD_END);
  p.edit("B", "b.mjs", "export const b = 3;\n");
  blocked(p.stop("A"));
});

test("shared folder: which commands end with a check", () => {
  for (const c of ["printf x > a && test-gate unit", "sed -i s/a/b/ x; node C:/x/bin/test-gate.mjs unit 2>&1 | tail -5", 'node g; node "C:/x y/bin/test-gate.mjs" unit']) assert.equal(closingCheck(c, false), "unit", c);
  for (const c of ["test-gate unit; rm a", "rm a & test-gate unit", "rm a | test-gate unit", "test-gate unit | tee a", "for f in a; do test-gate unit; rm $f; done", "(rm a; test-gate unit)", "trap 'rm a' EXIT; test-gate unit", "echo 'x; test-gate unit'", "echo $(test-gate unit)", "node g; exit; test-gate unit", "node g || test-gate unit", "node g # x; test-gate unit", "test-gate unit | tail -3; node gen.js; test-gate --status unit | tail -3", "node gen.js; test-gate unit --status", "test-gate unit; node gen.js; test-gate unit"]) assert.equal(closingCheck(c, false), undefined, c);
});

const cli = (p, name) => spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), name], { cwd: p.root, env: p.env }).status;

test("shared folder: a command whose closing check was skipped, or ran beside one of the other session, proves nothing", (t) => {
  for (const other of [false, true]) {
    const p = project(t);
    two(p);
    const c = p.before("A", "Bash", { command: "node gen.js && test-gate unit" });
    if (other) assert.equal(p.unit("B"), 0);
    else assert.equal(cli(p, "unit"), 0);
    p.put("a.mjs", 'export const n = "x";\n');
    // skipped by &&: the command fails. With the other session there it does not count even when it reports success
    c.end(GOOD_END, other ? "PostToolUse" : "PostToolUseFailure");
    p.edit("B", "b.mjs", "export const b = 2;\n");
    blocked(p.stop("A"));
  }
});

test("shared folder: a check that was stopped half way, or still runs beside another one, can have written files", (t) => {
  for (const command of ["test-gate fmt", "test-gate fmt & test-gate unit"]) {
    const p = project(t);
    p.put("test-gate.config.json", JSON.stringify({ checks: { unit: { cmd: "node --test --test-reporter=spec" }, fmt: { cmd: "node fmt.mjs" } }, stopGate: { checks: ["unit"] } }));
    two(p);
    p.edit("A", "b.mjs", "export const b = 2;\n");
    assert.equal(p.unit("A"), 0);
    p.before("A", "Bash", { command }).end(GOOD_END, command.includes("&") ? "PostToolUse" : "PostToolUseFailure");
    p.put("a.mjs", 'export const n = "x";\n');
    p.edit("B", "b.mjs", "export const b = 3;\n");
    blocked(p.stop("A"));
  }
});

test("shared folder: an edit outside of the project that was written after the pass", (t) => {
  const p = project(t);
  const lock = path.join(p.top, "lock.json");
  fs.writeFileSync(lock, "1");
  p.put("test-gate.config.json", JSON.stringify({ checks: { unit: { cmd: "node --test --test-reporter=spec" } }, hashFiles: ["../lock.json"] }));
  two(p);
  p.tool("A", "Edit", { file_path: lock });
  assert.equal(p.unit("B"), 0);
  fs.writeFileSync(lock, "2");
  p.edit("B", "b.mjs", "export const b = 2;\n");
  blocked(p.stop("A"));
});

const FMT = JSON.stringify({ checks: { unit: { cmd: "node --test --test-reporter=spec" }, fmt: { cmd: "node fmt.mjs" } }, stopGate: { checks: ["unit"] } });

test("shared folder: a clean second run does not speak for the first one, which was stopped after it wrote", (t) => {
  for (const [event, response] of [["PostToolUseFailure", {}], ["PostToolUse", { backgroundTaskId: "b1" }]]) {
    const p = project(t);
    p.put("fmt.mjs", "");
    p.put("test-gate.config.json", FMT);
    two(p);
    p.edit("A", "b.mjs", "export const b = 2;\n");
    assert.equal(p.unit("A"), 0);
    p.before("A", "Bash", { command: "test-gate fmt" }).end(response, event);
    p.put("a.mjs", 'export const n = "x";\n');
    p.bash("A", "test-gate fmt");
    assert.equal(cli(p, "fmt"), 0);
    p.edit("B", "c.mjs", "1;\n");
    blocked(p.stop("A"));
  }
});

test("shared folder: a check that failed after the pass was not stopped, and a stopped one before the pass is over", (t) => {
  const p = project(t);
  p.put("fmt.mjs", "process.exit(1);\n");
  p.put("test-gate.config.json", FMT);
  two(p);
  p.edit("A", "b.mjs", "export const b = 2;\n");
  p.before("A", "Bash", { command: "test-gate fmt" }).end({}, "PostToolUseFailure");
  assert.equal(p.unit("A"), 0);
  const c = p.before("A", "Bash", { command: "test-gate fmt" });
  assert.equal(cli(p, "fmt"), 1);
  c.end({}, "PostToolUseFailure");
  p.edit("B", "c.mjs", "1;\n");
  assert.match(allowed(p.stop("A")).systemMessage, /unit passed/);
});

test("shared folder: what sessions usually do around a pass does not spoil it", (t) => {
  const p = project(t);
  two(p);
  p.start("Z");
  p.before("Z", "Agent", { prompt: "x" }); // an old session with a subagent, and one command that never came back
  p.bash("A", "npm ls");
  p.edit("A", "tmp.mjs", "1;\n");
  p.bash("A", "rm tmp.mjs");
  fs.rmSync(path.join(p.root, "tmp.mjs"));
  const c = p.before("A", "Bash", { command: "printf x > b.mjs && test-gate unit" });
  p.put("b.mjs", "export const b = 2;\n");
  assert.equal(cli(p, "unit"), 0);
  c.end(GOOD_END);
  p.bash("A", "git add -A && git commit -m x && git push");
  p.edit("B", "a.mjs", "export const n = 2;\n");
  assert.match(allowed(p.stop("A")).systemMessage, /unit passed/);
});

test("shared folder: a push keeps the pass with the hook of test-gate, not with another one", (t) => {
  for (const own of [true, false]) {
    const p = project(t);
    const installed = spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "hook", "install", "git", "--check=unit"], { cwd: p.root, env: p.env, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr);
    if (!own) fs.appendFileSync(path.join(p.root, ".git", "hooks", "pre-push"), "node gen.js\n");
    two(p);
    p.edit("A", "b.mjs", "export const b = 2;\n");
    assert.equal(p.unit("A"), 0);
    p.bash("A", "git push");
    p.edit("B", "a.mjs", "export const n = 2;\n");
    if (own) allowed(p.stop("A"));
    else blocked(p.stop("A"));
  }
});

test("shared folder: a check named with --cwd counts for that project only", (t) => {
  for (const here of [true, false]) {
    const p = project(t);
    fs.mkdirSync(path.join(p.top, "other one"), { recursive: true });
    two(p);
    p.edit("A", "b.mjs", "export const b = 2;\n");
    assert.equal(p.unit("A"), 0);
    p.bash("A", `test-gate unit --cwd="${(here ? p.root : path.join(p.top, "other one")).replaceAll("\\", "/")}"`);
    p.edit("B", "a.mjs", "export const n = 2;\n");
    if (here) allowed(p.stop("A"));
    else blocked(p.stop("A"));
  }
});

test("shared folder: where a command runs its checks and commits", () => {
  const at = path.resolve("/w/p");
  const of = (c) => foldersOf(c, false, at)?.map((f) => path.relative(at, f).replaceAll("\\", "/")) ?? null;
  assert.deepEqual(of("test-gate unit && git commit -m \"$(cat <<'EOF'\nx\nEOF\n)\""), [""]);
  assert.deepEqual(of("cd web && cd .. && test-gate unit"), [""]);
  assert.deepEqual(of("cd ../o && test-gate fmt; git push"), ["../o"]);
  assert.deepEqual(of("git -C ../o push; git commit -m x; test-gate unit --cwd=../q"), ["../o", "", "../q"]);
  assert.deepEqual(of("cd 'my app' && git push"), ["my app"]);
  assert.deepEqual(of("npm ls"), []);
  for (const c of ["(cd web); cd ../o; git push", "cd - && git push", "cd $D && git push", "cd ~/x && git push", "cd && git push", "popd; git push", "cd x | cat; git push"]) assert.equal(of(c), null, c);
  if (process.platform === "win32") assert.deepEqual(foldersOf("cd /c/w/p && git push", false, at), ["c:\\w\\p"]);
});

test("shared folder: a check, a commit or a push in another project is a command like any other", (t) => {
  for (const [command, fine] of [["cd sub && test-gate unit && git push", true], ["cd ../o && git push", false], ["git -C ../o push", false], ["git -C ../o commit -m x", false], ["cd ../o && test-gate unit", false], ["cd nested && test-gate unit", false]]) {
    const p = project(t);
    fs.mkdirSync(path.join(p.root, "sub"));
    fs.mkdirSync(path.join(p.root, "nested"));
    p.put("nested/test-gate.config.json", '{"checks":{"unit":{"cmd":"node x.js"}}}');
    fs.mkdirSync(path.join(p.top, "o"));
    execFileSync("git", ["init", "-q"], { cwd: path.join(p.top, "o") });
    two(p);
    p.edit("A", "b.mjs", "export const b = 2;\n");
    assert.equal(p.unit("A"), 0);
    p.bash("A", command);
    p.edit("B", "c.mjs", "1;\n");
    if (fine) allowed(p.stop("A"));
    else blocked(p.stop("A"));
  }
});

test("shared folder: a check that the other session ran meanwhile does not speak for one of this session", (t) => {
  const p = project(t);
  p.put("fmt.mjs", "");
  p.put("test-gate.config.json", FMT);
  two(p);
  // the closing check never ran and a pipe hid it; the other session tested and committed in one command
  const c = p.before("A", "Bash", { command: "node gen.js; test-gate unit 2>&1 | tail -3" });
  const other = p.before("B", "Bash", { command: "test-gate unit && git commit -am x" });
  assert.equal(cli(p, "unit"), 0);
  other.end(GOOD_END);
  p.put("a.mjs", 'export const n = "x";\n');
  c.end(GOOD_END);
  p.edit("B", "c.mjs", "1;\n");
  blocked(p.stop("A"));
  p.put("a.mjs", "export const n = 1;\n");
  assert.equal(p.unit("A"), 0);
  const stopped = p.before("A", "Bash", { command: "test-gate fmt" });
  p.put("a.mjs", 'export const n = "x";\n');
  const whole = p.before("B", "Bash", { command: "test-gate fmt" });
  assert.equal(cli(p, "fmt"), 0);
  whole.end(GOOD_END);
  stopped.end({}, "PostToolUseFailure");
  p.edit("B", "c.mjs", "2;\n");
  blocked(p.stop("A"));
});
