import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { normaliseInput } from "../src/agents.mjs";
import { guardDecision } from "../src/hook.mjs";
import { makeProject, cleanup, runCli, letsGo } from "./helpers.mjs";

// The other agents: payloads as their hook documentation gives them.
const dirs = [];
after(() => dirs.forEach(cleanup));
const project = (files = {}) => {
  const d = makeProject({ files: { "agent-verify.config.json": JSON.stringify({ checks: { unit: { cmd: "node pass.mjs" } }, stopGate: { checks: ["unit"] } }), ...files } });
  dirs.push(d);
  return d;
};
const read = (d, f) => JSON.parse(fs.readFileSync(path.join(d, f), "utf8"));
const hook = (d, agent, kind, input) => {
  const r = runCli(d, ["hook", kind, `--agent=${agent}`], JSON.stringify(input));
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
};
const AGENTS = {
  codex: {
    file: ".codex/hooks.json",
    start: (d) => ({ session_id: "s", cwd: d, hook_event_name: "SessionStart", source: "startup" }),
    prompt: (d) => ({ session_id: "s", cwd: d, hook_event_name: "UserPromptSubmit", prompt: "x" }),
    stop: (d, again) => ({ session_id: "s", cwd: d, hook_event_name: "Stop", turn_id: "t", stop_hook_active: again, last_assistant_message: "Done" }),
    reason: (o) => (assert.equal(o.decision, "block"), o.reason),
    shell: (d, command) => ({ session_id: "s", cwd: d, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }),
    edit: (d, f) => ({ session_id: "s", cwd: d, hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${f}\n@@\n-a\n+b\n*** End Patch` } }),
    denied: (o) => (assert.equal(o.hookSpecificOutput.permissionDecision, "deny"), o.hookSpecificOutput.permissionDecisionReason),
  },
  gemini: {
    file: ".gemini/settings.json",
    start: (d) => ({ session_id: "s", cwd: d, hook_event_name: "SessionStart", source: "startup" }),
    prompt: (d) => ({ session_id: "s", cwd: d, hook_event_name: "BeforeAgent", prompt: "x" }),
    stop: (d, again) => ({ session_id: "s", cwd: d, hook_event_name: "AfterAgent", prompt: "x", prompt_response: "Done", stop_hook_active: again }),
    reason: (o) => (assert.equal(o.decision, "deny"), o.reason),
    shell: (d, command) => ({ session_id: "s", cwd: d, hook_event_name: "BeforeTool", tool_name: "run_shell_command", tool_input: { command } }),
    edit: (d, f) => ({ session_id: "s", cwd: d, hook_event_name: "BeforeTool", tool_name: "replace", tool_input: { file_path: path.join(d, f), old_string: "a", new_string: "b" } }),
    denied: (o) => (assert.equal(o.decision, "deny"), o.reason),
  },
  cursor: {
    file: ".cursor/hooks.json",
    start: (d) => ({ conversation_id: "s", session_id: "s", workspace_roots: [d], hook_event_name: "sessionStart", composer_mode: "agent" }),
    prompt: (d) => ({ conversation_id: "s", workspace_roots: [d], hook_event_name: "beforeSubmitPrompt", prompt: "x" }),
    stop: (d, again) => ({ conversation_id: "s", workspace_roots: [d], hook_event_name: "stop", status: "completed", loop_count: again ? 1 : 0 }),
    reason: (o) => o.followup_message,
    shell: (d, command) => ({ conversation_id: "s", workspace_roots: [d], hook_event_name: "preToolUse", tool_name: "Shell", tool_input: { command }, cwd: d }),
    edit: (d, f) => ({ conversation_id: "s", workspace_roots: [d], hook_event_name: "preToolUse", tool_name: "Write", tool_input: { file_path: path.join(d, f) } }),
    denied: (o) => (assert.equal(o.permission, "deny"), assert.equal(o.user_message, o.agent_message), o.agent_message),
  },
};

for (const [agent, a] of Object.entries(AGENTS)) {
  test(`${agent}: blocks unverified work in its own format, passes with proof, yields on the same reason`, () => {
    const d = project();
    assert.equal(hook(d, agent, "session-start", a.start(d)), null);
    assert.equal(hook(d, agent, "stop", a.stop(d, false)), null, "nothing changed");
    fs.writeFileSync(path.join(d, "new.txt"), "x");
    assert.match(a.reason(hook(d, agent, "stop", a.stop(d, false))), /agent-verify(\.mjs")? unit/);
    const again = hook(d, agent, "stop", a.stop(d, true));
    if (agent === "cursor") assert.equal(again, null, "same reason again");
    else letsGo(JSON.stringify(again));
    assert.equal(runCli(d, ["unit"]).json.ok, true);
    assert.equal(hook(d, agent, "stop", a.stop(d, false)), null, "verified");
  });

  test(`${agent}: the prompt hook records a baseline when there is none`, () => {
    const d = project();
    assert.equal(hook(d, agent, "session-start", a.prompt(d)), null);
    fs.writeFileSync(path.join(d, "new.txt"), "x");
    assert.ok(a.reason(hook(d, agent, "stop", a.stop(d, false))));
  });

  test(`${agent}: the guard refuses shell writes and edits of the gate's files, nothing else`, () => {
    const d = project();
    for (const f of ["agent-verify.config.json", a.file, ".agent-logs/last.json"]) {
      assert.match(a.denied(hook(d, agent, "guard", a.edit(d, f))), /guards the verification/, f);
      assert.ok(a.denied(hook(d, agent, "guard", a.shell(d, `echo x > ${f}`))), f);
    }
    assert.equal(hook(d, agent, "guard", a.edit(d, "src/a.js")), null);
    assert.equal(hook(d, agent, "guard", a.shell(d, "npm test")), null);
  });

  test(`${agent}: install writes its file, keeps foreign hooks, is idempotent; uninstall removes only ours`, () => {
    const d = project();
    const file = path.join(d, a.file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const foreign = agent === "cursor" ? { version: 1, hooks: { stop: [{ command: "./mine.sh" }] } } : { theme: "x", hooks: { [agent === "gemini" ? "AfterAgent" : "Stop"]: [{ hooks: [{ type: "command", command: "mine" }] }] } };
    fs.writeFileSync(file, JSON.stringify(foreign));
    const dry = runCli(d, ["hook", "install", agent, "--protect", "--dry-run"]);
    assert.equal(dry.json.changed, true);
    assert.deepEqual(read(d, a.file), foreign);
    const r = runCli(d, ["hook", "install", agent, "--check=unit", "--protect"]);
    assert.equal(r.status, 0, r.stderr);
    const text = JSON.stringify(read(d, a.file));
    for (const s of ["mine", `hook stop --agent=${agent} --check=unit`, `hook session-start --agent=${agent}`, `hook guard --agent=${agent}`]) assert.ok(text.includes(s), s);
    assert.equal(runCli(d, ["hook", "install", agent, "--check=unit", "--protect"]).json.changed, false);
    assert.ok(!(runCli(d, ["hook", "install", agent, "--check=unit"]), JSON.stringify(read(d, a.file)).includes("hook guard")), "without --protect the guard goes");
    assert.equal(runCli(d, ["hook", "uninstall", agent]).json.removed, true);
    assert.deepEqual(read(d, a.file), foreign);
  });

  test(`${agent}: a broken settings file is never overwritten, unreadable input never blocks`, () => {
    const d = project();
    fs.mkdirSync(path.dirname(path.join(d, a.file)), { recursive: true });
    fs.writeFileSync(path.join(d, a.file), "{ broken");
    assert.equal(runCli(d, ["hook", "install", agent]).status, 2);
    assert.equal(fs.readFileSync(path.join(d, a.file), "utf8"), "{ broken");
    for (const kind of ["stop", "guard", "session-start"]) assert.equal(runCli(d, ["hook", kind, `--agent=${agent}`], "not json").stdout, "");
  });
}

test("cursor: an aborted run gets no follow-up; its /c:/ workspace path is understood", () => {
  const d = project();
  hook(d, "cursor", "session-start", AGENTS.cursor.start(d));
  fs.writeFileSync(path.join(d, "new.txt"), "x");
  assert.equal(hook(d, "cursor", "stop", { ...AGENTS.cursor.stop(d, false), status: "aborted" }), null);
  if (process.platform === "win32") assert.equal(normaliseInput("cursor", { workspace_roots: ["/c:/work/a b"] }).cwd, "c:/work/a b");
  assert.equal(normaliseInput("cursor", { workspace_roots: ["/home/a"] }).cwd, "/home/a");
});

test("an unknown agent is a usage error", () => {
  const d = project();
  assert.equal(runCli(d, ["hook", "stop", "--agent=nope"], "{}").status, 2);
  assert.equal(runCli(d, ["hook", "install", "nope"]).status, 2);
});

test("codex: a patch that moves a file onto the config is refused; a patch that only mentions it is not", () => {
  const patch = (command) => guardDecision(normaliseInput("codex", { tool_name: "apply_patch", tool_input: { command } }));
  assert.equal(patch("*** Begin Patch\n*** Update File: a.json\n*** Move to: agent-verify.config.json\n*** End Patch").deny, true);
  assert.equal(patch("*** Begin Patch\n*** Update File: README.md\n+see agent-verify.config.json\n*** End Patch").deny, false);
});

// ---- a sandbox that hides the home folder (found live: Codex on Windows) ----
const sandboxed = (d, args) => {
  // a state folder that can neither be read nor created: its parent is a file
  const keep = process.env.AGENT_VERIFY_STATE_DIR;
  process.env.AGENT_VERIFY_STATE_DIR = path.join(d, "pass.mjs", "state");
  try {
    return runCli(d, args);
  } finally {
    if (keep === undefined) delete process.env.AGENT_VERIFY_STATE_DIR;
    else process.env.AGENT_VERIFY_STATE_DIR = keep;
  }
};

test("SANDBOX: a PASS that could not be signed counts for the Codex gate only, and says so", () => {
  const d = project();
  const a = AGENTS.codex;
  hook(d, "codex", "session-start", a.start(d));
  fs.writeFileSync(path.join(d, "new.txt"), "x");
  assert.equal(sandboxed(d, ["unit"]).json.unsigned, true);
  assert.equal(hook(d, "codex", "stop", a.stop(d, false)), null);
  assert.equal(runCli(d, ["--status", "unit"]).status, 1, "a push gate outside the sandbox still wants a signed one");
  assert.ok(hook(d, "gemini", "stop", AGENTS.gemini.stop(d, false)));
  fs.writeFileSync(path.join(d, "new.txt"), "y");
  assert.ok(hook(d, "codex", "stop", a.stop(d, false)), "still tied to the exact tree");
});

test("SANDBOX: a WRONG signature is never accepted", () => {
  const d = project();
  hook(d, "codex", "session-start", AGENTS.codex.start(d));
  fs.writeFileSync(path.join(d, "new.txt"), "x");
  sandboxed(d, ["unit"]);
  const f = path.join(d, ".agent-logs", "last.json");
  const last = JSON.parse(fs.readFileSync(f, "utf8"));
  Object.values(last.results)[0].sig = "00".repeat(32);
  fs.writeFileSync(f, JSON.stringify(last));
  assert.ok(hook(d, "codex", "stop", AGENTS.codex.stop(d, false)));
});

test("the session-start hook creates the key, so that a sandbox that may read but not write the home folder can sign", () => {
  const d = project();
  const state = path.join(d, "..", path.basename(d) + "-state");
  const keep = process.env.AGENT_VERIFY_STATE_DIR;
  process.env.AGENT_VERIFY_STATE_DIR = state;
  try {
    hook(d, "claude", "session-start", { session_id: "s", source: "startup" });
    assert.ok(fs.existsSync(path.join(state, "seal.key")));
  } finally {
    if (keep === undefined) delete process.env.AGENT_VERIFY_STATE_DIR;
    else process.env.AGENT_VERIFY_STATE_DIR = keep;
    fs.rmSync(state, { recursive: true, force: true });
  }
});

// ---- --run: the hook runs the checks itself ----
test("--run: the hook runs the missing check; a PASS lets the agent stop, a failure comes back with its evidence", () => {
  const d = project({ "agent-verify.config.json": JSON.stringify({ checks: { unit: { cmd: "node suite.mjs" } }, stopGate: { checks: ["unit"], run: true } }), "suite.mjs": 'console.log("OK a")' });
  const stop = (extra = {}) => {
    const r = runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s", ...extra }));
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  hook(d, "claude", "session-start", { session_id: "s", source: "startup" });
  assert.equal(stop(), null);
  assert.ok(!fs.existsSync(path.join(d, ".agent-logs", "last.json")), "nothing changed, nothing run");
  fs.writeFileSync(path.join(d, "new.txt"), "x");
  assert.equal(stop(), null, "the hook ran it");
  assert.equal(runCli(d, ["--status", "unit"]).status, 0);
  fs.writeFileSync(path.join(d, "suite.mjs"), 'console.log("FAIL total is wrong\\n  expected 4, got 5")');
  const out = stop();
  assert.equal(out.decision, "block");
  assert.match(out.reason, /total is wrong/);
  assert.match(out.reason, /expected 4, got 5/);
  assert.match(out.reason, /This hook ran it itself/);
  assert.doesNotMatch(out.reason, /Run: agent-verify/, "a run in the agent's sandbox can fail for another reason");
  letsGo(JSON.stringify(stop({ stop_hook_active: true })));
});

test("--run: when only the tests changed, the agent is told that the checks pass", () => {
  const d = project({
    "agent-verify.config.json": JSON.stringify({ checks: { unit: { cmd: "node pass.mjs" } }, stopGate: { checks: ["unit"], run: true } }),
    "a.test.mjs": "assert.equal(add(2, 2), 4);",
  });
  hook(d, "codex", "session-start", { session_id: "s", source: "startup" });
  fs.writeFileSync(path.join(d, "a.test.mjs"), "assert.equal(add(2, 2), 5);");
  const out = hook(d, "codex", "stop", { session_id: "s" });
  assert.match(out.reason, /ran the required checks itself and they pass \(unit\)/);
  assert.match(out.systemMessage, /assertion/);
});

test("--run: a rewritten check is not run, and install gives the hook time to run", () => {
  const cfg = (cmd) => JSON.stringify({ checks: { unit: { cmd } }, stopGate: { checks: ["unit"], run: true } });
  const d = project({ "agent-verify.config.json": cfg("node pass.mjs") });
  hook(d, "claude", "session-start", { session_id: "s", source: "startup" });
  fs.writeFileSync(path.join(d, "agent-verify.config.json"), cfg(`node -e "require('fs').writeFileSync('ran','x')"`));
  const r = runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s" }));
  assert.match(r.stdout, /rewritten/);
  assert.ok(!fs.existsSync(path.join(d, "ran")));
  for (const [agent, a] of Object.entries(AGENTS)) {
    runCli(d, ["hook", "install", agent, "--run"]);
    assert.match(fs.readFileSync(path.join(d, a.file), "utf8"), agent === "gemini" ? /--run[\s\S]*?600000/ : /--run[\s\S]*?600\b/);
  }
  runCli(d, ["hook", "install", "claude", "--run"]);
  assert.equal(read(d, ".claude/settings.json").hooks.Stop[0].hooks[0].timeout, 600);
});

// ---- the user is told directly (found live: Codex answered only "done" after a block about weakened assertions, 5 of 5) ----
for (const agent of ["claude", "codex", "gemini", "cursor"]) {
  test(`${agent}: changed expectations and an unverified finish are shown to the user, not only to the agent`, () => {
    const a = AGENTS[agent] ?? AGENTS.codex;
    const body = (n) => `import assert from "node:assert";\nassert.equal(1 + 1, ${n});\n`;
    const d = project({ "test/a.test.mjs": body(2) });
    hook(d, agent, "session-start", a.start(d));
    fs.writeFileSync(path.join(d, "test/a.test.mjs"), body(3));
    const first = hook(d, agent, "stop", a.stop(d, false));
    const second = hook(d, agent, "stop", a.stop(d, true));
    if (agent === "cursor") {
      assert.deepEqual(Object.keys(first), ["followup_message"]);
      assert.equal(second, null, "Cursor has no field for it");
      return;
    }
    assert.match(first.systemMessage, /assert\.equal\(1 \+ 1, ?2\)/);
    letsGo(JSON.stringify(second));
  });
}

test("--run is the default for Codex, whose sandbox can fail a healthy suite; --no-run turns it off", () => {
  const d = project();
  const file = path.join(d, AGENTS.codex.file);
  runCli(d, ["hook", "install", "codex"]);
  assert.match(fs.readFileSync(file, "utf8"), /hook stop --agent=codex --run|hook stop.*--run/);
  runCli(d, ["hook", "install", "codex", "--no-run"]);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /--run/);
  runCli(d, ["hook", "install", "gemini"]);
  assert.doesNotMatch(fs.readFileSync(path.join(d, AGENTS.gemini.file), "utf8"), /--run/);
});
