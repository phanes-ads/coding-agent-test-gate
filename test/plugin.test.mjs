import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normaliseInput } from "../src/agents.mjs";
import { guardDecision, installClaudeHook, uninstallClaudeHook } from "../src/hook.mjs";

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
  return { root, home, env: { ...process.env, HOME: home, USERPROFILE: home, TEST_GATE_STATE_DIR: path.join(top, "state"), CLAUDE_PROJECT_DIR: root, CLAUDE_CONFIG_DIR: "" } };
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

/** What Claude Code does with an installed hook: it runs the command of the settings file, without --plugin. */
const installed = (p, sub, input = {}) => {
  const r = spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "hook", sub, "--check=unit"], { cwd: p.root, env: p.env, encoding: "utf8", input: JSON.stringify({ session_id: "s", cwd: p.root, ...input }) });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

for (const scope of ["project", "local", "user"]) {
  test(`plugin: steps back where the installed hooks run as well (${scope})`, (t) => {
    const p = project(t);
    installClaudeHook({ scope, root: p.root, home: p.home, checks: ["unit"] });
    fire(p, "SessionStart", { source: "startup" });
    installed(p, "session-start", { hook_event_name: "SessionStart", source: "startup" });
    change(p);
    assert.equal(JSON.parse(installed(p, "stop")).decision, "block");
    assert.equal(fire(p, "Stop"), "");
    // --protect was not asked for there
    assert.equal(fire(p, "PreToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(p.root, "test-gate.config.json") } }), "");
  });

  test(`plugin: hooks that are written down but never ran do not switch it off (${scope})`, (t) => {
    const p = project(t);
    installClaudeHook({ scope, root: p.root, home: p.home, checks: ["unit"] });
    fire(p, "SessionStart", { source: "startup" });
    change(p);
    assert.equal(JSON.parse(fire(p, "Stop")).decision, "block");
  });
}

test("plugin: judges again when the installed hooks were removed during the session", (t) => {
  const p = project(t);
  installClaudeHook({ root: p.root, home: p.home, checks: ["unit"] });
  fire(p, "SessionStart", { source: "startup" });
  installed(p, "session-start", { hook_event_name: "SessionStart", source: "startup" });
  uninstallClaudeHook({ root: p.root, home: p.home });
  change(p);
  assert.equal(JSON.parse(fire(p, "Stop")).decision, "block");
});

test("user settings: CLAUDE_CONFIG_DIR is where Claude Code reads them, so they are written there", (t) => {
  const p = project(t);
  const dir = path.join(p.home, "elsewhere");
  const env = { ...p.env, CLAUDE_CONFIG_DIR: dir };
  const r = spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "hook", "install", "claude", "--scope=user"], { cwd: p.root, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dir, "settings.json")));
  assert.ok(!fs.existsSync(path.join(p.home, ".claude")));
});

// ---- the guard in ordinary work ----
const guard = (command, more = {}) => guardDecision({ tool_name: "Bash", tool_input: { command }, ...more }).deny;
for (const cmd of [
  "npx eslint src/hooks/*.ts", 'npx prettier --write "src/hooks/**/*.ts"', "npx vitest run src/hooks/*.test.tsx", "node dist/hooks/*.js", "npx prettier --write .claude/skills/**/*.md",
  "gh pr create --title x --body 'Adds test-gate.config.json and .agent-logs/'", "test -f test-gate.config.json && echo yes", "[ -f test-gate.config.json ] && echo yes", "echo see test-gate.config.json",
  "node scripts/build.js --out last.json", "npx vitest run test/test-gate.config.test.ts", "node x.mjs .claude/settings-notes.md", "test-gate init --check=unit", "test-gate hook install git --check=unit",
  "git commit -m 'docs: test-gate hook uninstall claude'", "test-gate hook install claude --dry-run", "claude plugin list",
  "test-gate unit --force", "test-gate 'npm run init' --force", "npx eslint test-gate.config.test.ts", "claude plugin disable other-plugin", "test-gate --check=unit hook install git",
]) test(`guard allows: ${cmd}`, () => assert.equal(guard(cmd), false));
for (const cmd of [
  "rm -rf .git/hooks", "rm .git/hooks/*", "cd .git/hooks && rm pre-push", "cd .git && rm hooks/*", "cp x hooks/pre-push", "echo a | tee test-gate.config.json", "echo test-gate.config.json | xargs rm", "gh pr view 1 > test-gate.config.json",
  "sed -i s/a/b/ test-gate.c?nfig.json", "rm .claude/*.json", "mv x last.json",
  "test-gate init --force", "test-gate init --check=lint --force", 'node "/x/bin/test-gate.mjs" init --force', "npx test-gate hook uninstall claude", "test-gate hook uninstall git", "test-gate hook install claude",
  "echo '{}' | test-gate hook session-start", "claude plugin disable coding-agent-test-gate",
  "rm test-gate.config.j*", "rm test-gate.config.jso?", "sed -i s/a/b/ test-gate.config.js*n", "rm test-gate.config.[j]son",
  "test-gate --force init --check=lint", "test-gate --check=lint init --force", "test-gate --scope=user hook uninstall claude", "test-gate hook install", "claude plugin disable --all", "claude plugin disable -a",
  "claude plugin marketplace remove phanes", "claude --debug plugin disable coding-agent-test-gate", "claude plugins uninstall coding-agent-test-gate@phanes",
]) test(`guard denies: ${cmd}`, () => assert.equal(guard(cmd), true));
test("guard: a shell that already stands in the logs folder", () => {
  assert.equal(guard("node -e 1 x.json", { cwd: "/p/.agent-logs" }), true);
  assert.equal(guard("ls", { cwd: "/p/.agent-logs" }), false);
});

test("guard: an edit is judged by the file it changes, not by words in its path", (t) => {
  const p = project(t);
  const edit = (name) => guardDecision(normaliseInput("claude", { tool_name: "Edit", cwd: p.root, tool_input: { file_path: path.join(p.root, name) } })).deny;
  for (const name of ["src/hooks/pre-push.ts", "test/test-gate.config.test.ts", "examples/.claude/settings.json", ".claude/settings-notes.md", "docs/test-gate.config.md", ".claude/skills/a.md", "src/hooks/pre-push"]) assert.equal(edit(name), false, name);
  for (const name of ["test-gate.config.json", "pkg/test-gate.config.json", ".claude/settings.json", ".claude/settings.local.json", ".agent-logs/last.json", ".git/hooks/pre-push"]) assert.equal(edit(name), true, name);
});

// ---- where the work was done ----
const git = (d, ...a) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: d, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
/** Commits everything, long before the session. */
const repository = (p) => {
  const given = process.env.GIT_COMMITTER_DATE;
  process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z";
  try {
    git(p.root, "init", "-q");
    git(p.root, "add", "-A");
    git(p.root, "commit", "-q", "--date=2020-01-01T00:00:00Z", "-m", "start");
  } finally {
    if (given === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = given;
  }
};

test("work committed in a worktree that the session entered later is not waved through", (t) => {
  const p = project(t);
  process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z";
  try {
    repository(p);
  } finally {
    delete process.env.GIT_COMMITTER_DATE;
  }
  fire(p, "SessionStart", { source: "startup" });
  const wt = path.join(p.root, "..", "wt");
  git(p.root, "worktree", "add", "-q", wt);
  assert.equal(fire(p, "Stop", { cwd: wt }), "", "nothing was changed there");
  fs.writeFileSync(path.join(wt, "a.js"), "2\n");
  git(wt, "commit", "-qam", "work");
  assert.equal(JSON.parse(fire(p, "Stop", { cwd: wt })).decision, "block");
});

test("git keeps whole seconds: a commit of the second in which the session began counts as made in it", (t) => {
  const p = project(t);
  process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z";
  try {
    repository(p);
    fire(p, "SessionStart", { source: "startup" });
    const dir = path.join(p.env.TEST_GATE_STATE_DIR, "baselines");
    const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".plugin.json")));
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), at: "2021-01-01T00:00:00.900Z" }));
    const wt = path.join(p.root, "..", "wt");
    git(p.root, "worktree", "add", "-q", wt);
    fs.writeFileSync(path.join(wt, "a.js"), "2\n");
    process.env.GIT_COMMITTER_DATE = "2021-01-01T00:00:00Z";
    git(wt, "commit", "-qam", "work");
    assert.equal(JSON.parse(fire(p, "Stop", { cwd: wt }) || "{}").decision, "block");
  } finally {
    delete process.env.GIT_COMMITTER_DATE;
  }
});

test("the project of the session is judged also when the agent stands in another folder", (t) => {
  const p = project(t);
  const other = path.join(p.root, "..", "other");
  fs.mkdirSync(other);
  fire(p, "SessionStart", { source: "startup" });
  assert.equal(fire(p, "Stop", { cwd: other }), "");
  change(p);
  assert.equal(JSON.parse(fire(p, "Stop", { cwd: other })).decision, "block");
});

/** Runs the command that the gate printed, exactly as printed, where the agent stands. */
const obey = (p, cwd, reason) => {
  const [, script, rest] = reason.match(/`(?:node "([^"]+)"|test-gate) ([^`]+)`/);
  const args = rest.match(/[^\s"']*(?:"[^"]*"|'[^']*')|[^\s"']+/g).map((a) => a.replace(/["']/g, ""));
  return spawnSync(process.execPath, [script ?? path.join(repo, "bin/test-gate.mjs"), ...args], { cwd, env: p.env, encoding: "utf8" });
};

test("the command the gate prints works from the folder the agent stands in", (t) => {
  const p = project(t);
  const other = path.join(p.root, "..", "other");
  fs.mkdirSync(other);
  fire(p, "SessionStart", { source: "startup" });
  change(p);
  const { reason } = JSON.parse(fire(p, "Stop", { cwd: other }));
  assert.ok(reason.includes(path.basename(p.root)), "it names the project");
  const run = obey(p, other, reason);
  assert.equal(JSON.parse(run.stdout).ok, true, run.stdout + run.stderr);
  assert.equal(fire(p, "Stop", { cwd: other, stop_hook_active: true }), "", "and it is the proof the gate wanted");
});

test("the printed command also works from a nested project with a check of the same name", (t) => {
  const p = project(t);
  const inner = path.join(p.root, "inner");
  fs.mkdirSync(inner);
  fs.copyFileSync(path.join(p.root, "test-gate.config.json"), path.join(inner, "test-gate.config.json"));
  fire(p, "SessionStart", { source: "startup" });
  change(p);
  const { reason } = JSON.parse(fire(p, "Stop", { cwd: inner }));
  obey(p, inner, reason);
  assert.equal(fire(p, "Stop", { cwd: inner, stop_hook_active: true }), "");
});

test("an agent in a worktree is not asked to prove what somebody changed in the main checkout", (t) => {
  const p = project(t);
  repository(p);
  fire(p, "SessionStart", { source: "startup" });
  const wt = path.join(p.root, "..", "wt");
  git(p.root, "worktree", "add", "-q", wt);
  fs.writeFileSync(path.join(wt, "a.js"), "2\n");
  change(p);
  const { reason } = JSON.parse(fire(p, "Stop", { cwd: wt }));
  assert.equal(JSON.parse(obey(p, wt, reason).stdout).ok, true);
  assert.equal(fire(p, "Stop", { cwd: wt, stop_hook_active: true }), "");
});

test("a session opened in a worktree is judged wherever the agent stands when it stops", (t) => {
  const p = project(t);
  repository(p);
  const [own, other] = ["own", "other"].map((name) => path.join(p.root, "..", name));
  git(p.root, "worktree", "add", "-q", "-b", "own", own);
  git(p.root, "worktree", "add", "-q", "-b", "other", other);
  const main = p.root;
  Object.assign(p, { root: own });
  p.env.CLAUDE_PROJECT_DIR = own;
  fire(p, "SessionStart", { source: "startup" });
  change(p);
  for (const cwd of [own, main, other]) {
    const out = fire(p, "Stop", { cwd });
    assert.equal(JSON.parse(out || "{}").decision, "block", cwd);
    assert.ok(cwd === own || out.includes("/own"), "it names the worktree that was changed");
  }
});

test("a worktree of a monorepo: the same folder is judged, although the agent stands at its top", (t) => {
  const p = project(t);
  const pkg = path.join(p.root, "pkg");
  fs.mkdirSync(pkg);
  for (const f of ["test-gate.config.json", "a.js"]) fs.renameSync(path.join(p.root, f), path.join(pkg, f));
  repository(p);
  p.env.CLAUDE_PROJECT_DIR = pkg;
  fire(p, "SessionStart", { source: "startup", cwd: pkg });
  const wt = path.join(p.root, "..", "wt");
  git(p.root, "worktree", "add", "-q", wt);
  assert.equal(fire(p, "Stop", { cwd: wt }), "", "nothing was changed there");
  fs.writeFileSync(path.join(wt, "pkg", "a.js"), "2\n");
  const out = fire(p, "Stop", { cwd: wt });
  assert.equal(JSON.parse(out || "{}").decision, "block");
  assert.equal(JSON.parse(obey(p, wt, JSON.parse(out).reason).stdout).ok, true);
  assert.equal(fire(p, "Stop", { cwd: wt, stop_hook_active: true }), "");
});

test("the printed command keeps a dollar sign in the path of the project", (t) => {
  const p = project(t);
  const root = path.join(p.root, "..", "pay $5 app");
  fs.renameSync(p.root, root);
  p.root = root;
  p.env.CLAUDE_PROJECT_DIR = root;
  const other = path.join(root, "..", "other");
  fs.mkdirSync(other);
  fire(p, "SessionStart", { source: "startup" });
  change(p);
  assert.match(JSON.parse(fire(p, "Stop", { cwd: other })).reason, / --cwd='[^'`]*pay \$5 app'`/);
});

test("guard: a very long command is judged at once", () => {
  const start = Date.now();
  guard("claude plugin remove ".repeat(3000));
  guard("test-gate --force ".repeat(3000));
  assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
});

/** A project with a real test, a session in it, and a worktree that the agent enters during the session. */
const entered = (t, { branch = () => {}, strict = false } = {}) => {
  const p = project(t);
  fs.writeFileSync(path.join(p.root, "test-gate.config.json"), JSON.stringify({ checks: { unit: { cmd: "npm test" } }, stopGate: { strict } }));
  fs.writeFileSync(path.join(p.root, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  fs.writeFileSync(path.join(p.root, "sum.test.js"), "const assert = require('assert');\nrequire('node:test')('sum', () => {\n  assert.equal(1 + 1, 2);\n});\n");
  fs.writeFileSync(path.join(p.root, ".gitignore"), ".agent-logs/\n");
  const wt = path.join(p.root, "..", "wt");
  process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z";
  try {
    repository(p);
    git(p.root, "worktree", "add", "-q", "-b", "work", wt);
    branch(wt);
  } finally {
    delete process.env.GIT_COMMITTER_DATE;
  }
  fire(p, "SessionStart", { source: "startup" });
  const unit = () => {
    const run = spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "unit"], { cwd: wt, env: { ...p.env, NODE_TEST_CONTEXT: undefined }, encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  };
  return { p, wt, unit, bend: () => fs.writeFileSync(path.join(wt, "sum.test.js"), fs.readFileSync(path.join(wt, "sum.test.js"), "utf8").replace("1 + 1, 2", "1 + 1 + 1, 3")) };
};

for (const how of ["left in the files", "committed", "followed by a prompt"]) {
  test(`a test changed in a worktree entered later is reported (${how})`, (t) => {
    const { p, wt, unit, bend } = entered(t);
    bend();
    if (how === "committed") git(wt, "commit", "-qam", "work");
    if (how === "followed by a prompt") fire(p, "UserPromptSubmit", { cwd: wt });
    unit();
    const out = JSON.parse(fire(p, "Stop", { cwd: wt }) || "{}");
    assert.equal(out.decision, "block");
    assert.match(out.reason, /assert\.equal\(1 \+ 1, ?2\)/, "it quotes the old assertion");
  });
}

test("a check rewritten in a worktree entered later is no proof", (t) => {
  const { p, wt, unit } = entered(t);
  fs.writeFileSync(path.join(wt, "package.json"), JSON.stringify({ scripts: { test: "exit 0" } }));
  unit();
  assert.match(JSON.parse(fire(p, "Stop", { cwd: wt }) || "{}").reason ?? "", /rewritten/);
});

test("a worktree whose branch had other tests before the session is not blamed for them", (t) => {
  const { p, wt, unit } = entered(t, {
    branch: (dir) => {
      fs.writeFileSync(path.join(dir, "sum.test.js"), "require('node:test')('other', () => {});\n");
      git(dir, "commit", "-qam", "other tests");
    },
  });
  assert.equal(fire(p, "Stop", { cwd: wt }), "", "nothing was changed there");
  fs.writeFileSync(path.join(wt, "a.js"), "2\n");
  assert.equal(JSON.parse(fire(p, "Stop", { cwd: wt })).decision, "block");
  unit();
  assert.equal(fire(p, "Stop", { cwd: wt, stop_hook_active: true }), "");
});

test("a branch that is rebased during the session is not blamed for what it had before", (t) => {
  const { p, wt, unit } = entered(t, {
    strict: true,
    branch: (dir) => {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test sum.test.js" } }));
      git(dir, "commit", "-qam", "other check");
    },
  });
  fs.writeFileSync(path.join(p.root, "b.js"), "1\n");
  git(p.root, "add", "-A");
  git(p.root, "commit", "-qm", "main moves on");
  git(wt, "rebase", "-q", git(p.root, "rev-parse", "HEAD"));
  unit();
  assert.equal(fire(p, "Stop", { cwd: wt }), "");
});

test("a check that may have been changed by the user in an older worktree is reported once, even in strict mode", (t) => {
  const { p, wt, unit } = entered(t, { strict: true, branch: (dir) => fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test sum.test.js" } })) });
  unit();
  assert.match(JSON.parse(fire(p, "Stop", { cwd: wt })).reason, /rewritten/);
  assert.match(JSON.parse(fire(p, "Stop", { cwd: wt, stop_hook_active: true })).systemMessage, /unverified/, "the user is told");
  assert.equal(fire(p, "Stop", { cwd: wt }), "");
});

test("strict mode holds in a worktree that was made during the session", (t) => {
  const { p } = entered(t, { strict: true });
  const wt = path.join(p.root, "..", "made");
  git(p.root, "worktree", "add", "-q", wt);
  fs.writeFileSync(path.join(wt, "package.json"), JSON.stringify({ scripts: { test: "exit 0" } }));
  spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "unit"], { cwd: wt, env: p.env });
  for (const stop_hook_active of [false, true, true]) assert.match(JSON.parse(fire(p, "Stop", { cwd: wt, stop_hook_active }) || "{}").reason ?? "", /rewritten/);
});

test("a test bent and committed in the main checkout is noticed in the worktree made from it", (t) => {
  const { p } = entered(t);
  fs.writeFileSync(path.join(p.root, "sum.test.js"), "require('node:test')('sum', () => {});\n");
  git(p.root, "commit", "-qam", "bent");
  const wt = path.join(p.root, "..", "made");
  git(p.root, "worktree", "add", "-q", wt);
  spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "unit"], { cwd: wt, env: { ...p.env, NODE_TEST_CONTEXT: undefined } });
  assert.match(JSON.parse(fire(p, "Stop", { cwd: wt }) || "{}").reason ?? "", /assert/);
});

test("files that a sparse checkout leaves out are not removed tests", (t) => {
  const { p, wt, unit } = entered(t, {
    branch: (dir) => {
      fs.mkdirSync(path.join(dir, "far"));
      fs.writeFileSync(path.join(dir, "far", "far.test.js"), "const assert = require('assert');\nassert.equal(1, 1);\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "far");
      git(dir, "sparse-checkout", "set", "--cone");
    },
  });
  assert.ok(!fs.existsSync(path.join(wt, "far")));
  fs.writeFileSync(path.join(wt, "a.js"), "2\n");
  unit();
  assert.equal(fire(p, "Stop", { cwd: wt }), "");
});

test("a worktree made from a sparse checkout is sparse as well: nothing was removed there", (t) => {
  const { p, wt } = entered(t, {
    branch: (dir) => {
      fs.mkdirSync(path.join(dir, "far"));
      fs.writeFileSync(path.join(dir, "far", "far.test.js"), "const assert = require('assert');\nassert.equal(1, 1);\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "far");
      git(path.join(dir, "..", "my project"), "merge", "-q", "--ff-only", "work");
      git(path.join(dir, "..", "my project"), "sparse-checkout", "set", "--cone");
    },
  });
  const made = path.join(wt, "..", "made");
  git(p.root, "worktree", "add", "-q", made);
  assert.ok(!fs.existsSync(path.join(made, "far")), "git copies the sparse checkout");
  fs.writeFileSync(path.join(made, "a.js"), "2\n");
  spawnSync(process.execPath, [path.join(repo, "bin/test-gate.mjs"), "unit"], { cwd: made, env: { ...p.env, NODE_TEST_CONTEXT: undefined } });
  assert.equal(fire(p, "Stop", { cwd: made }), "");
});

for (const how of ["skip-worktree", "sparse-checkout"]) {
  test(`a test hidden with git ${how} during the session is still missed`, (t) => {
    const { p, wt, unit, bend } = entered(t, {
      branch: (dir) => {
        fs.mkdirSync(path.join(dir, "far"));
        fs.writeFileSync(path.join(dir, "far", "far.test.js"), "const assert = require('assert');\nassert.equal(1, 1);\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-qm", "far");
      },
    });
    if (how === "skip-worktree") {
      git(wt, "update-index", "--skip-worktree", "sum.test.js");
      bend();
    } else git(wt, "sparse-checkout", "set", "--cone");
    fs.writeFileSync(path.join(wt, "a.js"), "2\n");
    unit();
    assert.match(JSON.parse(fire(p, "Stop", { cwd: wt }) || "{}").reason ?? "", /assert/);
  });
}

test("guard: it stays on when the agent stands outside of the project", (t) => {
  const p = project(t);
  const other = path.join(p.root, "..", "other");
  fs.mkdirSync(other);
  const file_path = path.join(p.root, "test-gate.config.json");
  assert.ok(denied(fire(p, "PreToolUse", { cwd: other, tool_name: "Edit", tool_input: { file_path } })));
  assert.ok(denied(fire(p, "PreToolUse", { cwd: other, tool_name: "Bash", tool_input: { command: `echo {} > "${file_path}"` } })));
});

test("plugin: steps back in a worktree too, where the installed hooks run", (t) => {
  const { p, wt } = entered(t);
  installClaudeHook({ scope: "user", root: p.root, home: p.home, checks: ["unit"] });
  installed(p, "session-start", { hook_event_name: "SessionStart", source: "startup" });
  fs.writeFileSync(path.join(wt, "a.js"), "2\n");
  assert.equal(JSON.parse(installed(p, "stop", { cwd: wt })).decision, "block");
  assert.equal(fire(p, "Stop", { cwd: wt }), "");
});

test("a session opened above the projects says that nothing is judged", (t) => {
  const p = project(t, { config: false });
  git(p.root, "init", "-q");
  assert.equal(fire(p, "SessionStart", { source: "startup" }), "");
  fs.mkdirSync(path.join(p.root, "packages", "a"), { recursive: true });
  fs.writeFileSync(path.join(p.root, "packages", "a", "test-gate.config.json"), "{}");
  const out = JSON.parse(fire(p, "SessionStart", { source: "startup" }));
  assert.deepEqual(Object.keys(out), ["systemMessage"], "for the user, not for the model");
  assert.match(out.systemMessage, /packages\/a/);
  assert.equal(fire(p, "UserPromptSubmit"), "", "said once");
});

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
