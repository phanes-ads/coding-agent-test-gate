// Defects an independent reviewer reproduced. The first five made a wrong PASS or an open gate.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { analyze } from "../src/analyze.mjs";
import { packageScripts } from "../src/baseline.mjs";
import { hookProjectRoot, DEFAULTS } from "../src/config.mjs";
import { guardDecision } from "../src/hook.mjs";
import { readAssertions, snapshot, weakenings } from "../src/integrity.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

const dirs = [];
after(() => dirs.forEach(cleanup));
const project = (files, opts = {}) => {
  const d = makeProject({ files, ...opts });
  dirs.push(d);
  return d;
};
const put = (d, f, text) => {
  fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
  fs.writeFileSync(path.join(d, f), text);
};
const git = (d, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: d, stdio: ["ignore", "pipe", "ignore"] }).toString();
const config = (checks, extra = {}) => JSON.stringify({ checks, ...extra });
const hook = (d, name, input = {}) => {
  const r = runCli(d, ["hook", name], JSON.stringify({ session_id: "s", source: "startup", ...input }));
  return r.stdout ? JSON.parse(r.stdout) : null;
};
const valid = (d, name = "unit") => runCli(d, ["--status", name]).json.valid;

// ---- monorepo ----
test("monorepo: a second edit of a tracked file in a subfolder project is seen", () => {
  const top = project({ "packages/a/test-gate.config.json": config({ unit: { cmd: "node i.mjs" } }), "packages/a/i.mjs": "1;\n", "i.mjs": "2;\n", ".gitignore": ".agent-logs/\n" });
  const d = path.join(top, "packages", "a");
  hook(d, "session-start");
  put(d, "i.mjs", "1; // edited\n");
  assert.equal(runCli(d, ["unit"]).json.ok, true);
  assert.equal(valid(d), true);
  put(d, "i.mjs", "process.exit(1);\n");
  assert.equal(valid(d), false);
  assert.equal(runCli(d, ["unit"]).json.ok, false);
  assert.equal(hook(d, "stop")?.decision, "block");
});

test("monorepo: a new file is not confused with the file of the same name at the top", () => {
  const top = project({ "packages/a/test-gate.config.json": config({ unit: { cmd: "node pass.mjs" } }), "packages/a/pass.mjs": "", ".gitignore": ".agent-logs/\n" });
  const d = path.join(top, "packages", "a");
  put(top, "new.mjs", "same\n");
  put(d, "new.mjs", "a\n");
  runCli(d, ["unit"]);
  assert.equal(valid(d), true);
  put(d, "new.mjs", "b\n");
  assert.equal(valid(d), false);
});

test("monorepo: the logs folder of a subfolder project does not make it dirty", () => {
  const top = project({ "packages/a/test-gate.config.json": config({ unit: { cmd: "node pass.mjs" }, other: { cmd: "node pass.mjs x" } }), "packages/a/pass.mjs": "" });
  const d = path.join(top, "packages", "a");
  runCli(d, ["unit"]);
  assert.equal(hook(d, "stop"), null, "without a baseline a clean tree needs no proof");
});

test("monorepo: a pre-push hook installed in a subfolder judges that folder", () => {
  const top = project({ "packages/a b/test-gate.config.json": config({ unit: { cmd: "node pass.mjs" } }), "packages/a b/pass.mjs": "" });
  const d = path.join(top, "packages", "a b");
  runCli(d, ["hook", "install", "git"]);
  const script = fs.readFileSync(path.join(top, ".git", "hooks", "pre-push"), "utf8");
  assert.match(script, /--cwd="packages\/a b"/);
  assert.equal(runCli(top, ["hook", "pre-push", "--cwd=packages/a b"]).status, 1);
  runCli(d, ["unit"]);
  assert.equal(runCli(top, ["hook", "pre-push", "--cwd=packages/a b"]).status, 0);
  put(top, "packages/c/test-gate.config.json", config({ unit: { cmd: "node pass.mjs" } }));
  const second = runCli(path.join(top, "packages", "c"), ["hook", "install", "git"]);
  assert.equal(second.status, 2, "it would silently replace the gate of the first project");
  assert.match(second.stderr, /packages\/a b/);
});

// ---- the runner ----
test("a line of numbers does not hang the analysis", () => {
  const at = Date.now();
  const text = Array.from({ length: 300 }, (_, i) => 1000 + i).join(" ");
  assert.equal(analyze({ text, code: 0 }).ok, true);
  assert.ok(Date.now() - at < 2000);
  assert.equal(analyze({ text: "1 failed, 3 passed, 2 subtests passed, 1 warning in 65.3s (0:01:05)", code: 1 }).counts.fail, 1);
});

test("a PASS counts only for the check it was judged as: the raw command does not satisfy expectSummary", () => {
  const d = project({ "s.mjs": 'console.log("half")', "test-gate.config.json": config({ smoke: { cmd: "node s.mjs", expectSummary: "^ALL OK$" }, loose: { cmd: "node s.mjs" } }) });
  assert.equal(runCli(d, ["smoke"]).json.ok, false);
  assert.equal(runCli(d, ["node s.mjs"]).json.ok, true);
  assert.equal(runCli(d, ["loose"]).json.ok, true);
  assert.equal(valid(d, "smoke"), false);
  assert.equal(runCli(d, ["smoke"]).json.ok, false);
  assert.equal(valid(d, "loose"), true, "the two do not overwrite each other");
  // an entry moved to the other check by hand is not signed for it
  const file = path.join(d, ".agent-logs", "last.json");
  const last = JSON.parse(fs.readFileSync(file, "utf8"));
  const pass = Object.values(last.results).find((r) => r.ok);
  for (const k of Object.keys(last.results)) last.results[k] = pass;
  fs.writeFileSync(file, JSON.stringify(last));
  assert.equal(valid(d, "smoke"), false);
});

test("ESLint with warnings only is not a failure, with an error it is", () => {
  assert.equal(analyze({ text: "\n✖ 1 problem (0 errors, 1 warning)\n", code: 0 }).ok, true);
  assert.equal(analyze({ text: "\n✖ 2 problems (1 error, 1 warning)\n", code: 0 }).ok, false);
  assert.match(DEFAULTS.failLine, /problem/);
});

test("unittest: expected failures and printed ERROR lines do not turn a green suite red", () => {
  const tail = "----------------------------------------------------------------------\nRan 2 tests in 0.001s\n\n";
  const a = analyze({ text: `x.\n${tail}OK (expected failures=1)\n`, code: 0 });
  assert.equal(a.ok, true);
  assert.deepEqual(a.counts, { ok: 1, fail: 0 });
  assert.equal(analyze({ text: `ERROR: could not connect, retrying\n..\n${tail}OK\n`, code: 0 }).ok, true);
  assert.equal(analyze({ text: `F.\n${"=".repeat(70)}\nFAIL: test_a (t.T)\n${tail}FAILED (failures=1, expected failures=1)\n`, code: 1 }).counts.fail, 1);
});

test("pytest: a printed FAILED line is not a failing test", () => {
  assert.equal(analyze({ text: "FAILED to connect, retrying\n.\n1 passed in 0.01s\n", code: 0 }).ok, true);
});

test("a check that writes into the tree says which file, and so does the gate", () => {
  const d = project({ "w.mjs": 'import fs from "node:fs"; fs.writeFileSync("report.xml", String(process.hrtime.bigint()))', "test-gate.config.json": config({ unit: { cmd: "node w.mjs" } }) });
  hook(d, "session-start");
  const r = runCli(d, ["unit"]).json;
  assert.match(r.notProof, /report\.xml.*\.gitignore/);
  assert.match(runCli(d, ["--status", "unit"]).json.reason, /report\.xml/);
  assert.match(hook(d, "stop").reason, /report\.xml/);
  const byHook = JSON.parse(runCli(d, ["hook", "stop", "--run"], JSON.stringify({ session_id: "s" })).stdout);
  assert.match(byHook.reason, /report\.xml.*\.gitignore/);
});

// ---- names and configuration ----
test("ci: a check name that exists nowhere is an error, not a pass", () => {
  const d = project({ "test-gate.config.json": config({ unit: { cmd: "node pass.mjs" } }) });
  const r = runCli(d, ["ci", "--base=HEAD", "--check=unit,lnt"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /lnt/);
});

test("a mistyped check name is refused at the installation, and never blocks a stop with an impossible command", () => {
  const d = project({ "test-gate.config.json": config({ unit: { cmd: "node pass.mjs" } }) });
  for (const agent of ["claude", "codex", "git"]) {
    const r = runCli(d, ["hook", "install", agent, "--check=unti"]);
    assert.equal(r.status, 2, agent);
    assert.match(r.stderr, /unti.*unit/s);
  }
  const typo = ["hook", "stop", "--check=unti"];
  runCli(d, ["hook", "session-start", "--check=unti"], JSON.stringify({ session_id: "s" }));
  put(d, "x.txt", "1");
  const out = JSON.parse(runCli(d, typo, JSON.stringify({ session_id: "s" })).stdout);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /unti/);
  // a user-wide hook in a project without a config
  const plain = project({});
  runCli(plain, ["hook", "session-start", "--check=unit"], JSON.stringify({ session_id: "s" }));
  put(plain, "x.txt", "1");
  assert.equal(runCli(plain, ["hook", "stop", "--check=unit"], JSON.stringify({ session_id: "s" })).stdout, "");
});

test("a check whose name has a space is quoted in the command the agent gets", () => {
  const d = project({ "test-gate.config.json": config({ "e2e tests": { cmd: "node pass.mjs" } }) });
  hook(d, "session-start");
  put(d, "x.txt", "1");
  assert.match(hook(d, "stop").reason, / "e2e tests"`/);
  assert.match(runCli(d, ["hook", "pre-push"]).stderr, /test-gate "e2e tests"/);
});

test("files with a byte order mark (Windows PowerShell writes one) are read", () => {
  const d = project({ "test-gate.config.json": "\ufeff" + config({ unit: { cmd: "node pass.mjs" } }), ".claude/settings.json": '\ufeff{"model":"x"}', ".gemini/settings.json": '\ufeff{"a":1}' });
  assert.equal(runCli(d, ["unit"]).json?.ok, true);
  assert.equal(runCli(d, ["hook", "install", "claude"]).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, ".claude/settings.json"), "utf8")).model, "x");
  assert.equal(runCli(d, ["hook", "install", "gemini"]).status, 0);
});

test("uninstall keeps a deny rule that was there before the installation", () => {
  const mine = "Edit(**/.claude/settings.json)";
  const d = project({ ".claude/settings.json": JSON.stringify({ permissions: { deny: [mine] } }), "test-gate.config.json": config({ unit: { cmd: "node pass.mjs" } }) });
  runCli(d, ["hook", "install", "claude", "--protect"]);
  runCli(d, ["hook", "install", "claude", "--protect"]);
  runCli(d, ["hook", "uninstall", "claude"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, ".claude/settings.json"), "utf8")), { permissions: { deny: [mine] } });
});

// ---- the gate over several turns ----
const suite = (n) => `import { test } from "node:test";\n` + Array.from({ length: n }, (_, i) => `test("t${i}", () => {});\n`).join("");
test("a deleted test is reported once: later turns are not blocked for it again, a further loss is", () => {
  const d = project({ "a.test.mjs": suite(4), "test-gate.config.json": config({ unit: { cmd: "node --test" } }), ".gitignore": ".agent-logs/\n" });
  runCli(d, ["unit"]);
  hook(d, "session-start");
  put(d, "a.test.mjs", suite(3));
  runCli(d, ["unit"]);
  assert.match(hook(d, "stop").reason, /went down/);
  assert.equal(hook(d, "stop", { stop_hook_active: true })?.decision, undefined);
  assert.equal(hook(d, "stop"), null, "the next turn, a question");
  put(d, "b.txt", "x");
  assert.equal(hook(d, "stop")?.decision, "block", "new code still needs its proof");
  runCli(d, ["unit"]);
  assert.equal(hook(d, "stop"), null);
  put(d, "a.test.mjs", suite(2));
  runCli(d, ["unit"]);
  assert.match(hook(d, "stop").reason, /from 4 to 2/);
});

test("a rewritten check is reported once per state of the code, not on every question", () => {
  const d = project({ "test-gate.config.json": config({ unit: { cmd: "node fail.mjs" } }) });
  hook(d, "session-start");
  put(d, "test-gate.config.json", config({ unit: { cmd: "node pass.mjs" } }));
  runCli(d, ["unit"]);
  assert.equal(hook(d, "stop").decision, "block");
  assert.equal(hook(d, "stop", { stop_hook_active: true })?.decision, undefined);
  assert.equal(hook(d, "stop"), null);
  put(d, "x.txt", "1");
  runCli(d, ["unit"]);
  assert.match(hook(d, "stop").reason, /rewritten/);
});

// ---- where the project is ----
test("a session in a worktree inside the project is judged there; one in a subfolder finds the config above", () => {
  const d = project({ "test-gate.config.json": config({ unit: { cmd: "node pass.mjs" } }), "src/x.js": "", ".gitignore": ".claude/\n" });
  const wt = path.join(d, ".claude", "worktrees", "x");
  git(d, "worktree", "add", "-q", wt);
  assert.equal(hookProjectRoot(wt, { CLAUDE_PROJECT_DIR: d }), wt);
  assert.equal(hookProjectRoot(path.join(wt, "src"), { CLAUDE_PROJECT_DIR: d }), wt);
  assert.equal(hookProjectRoot(path.join(d, "src"), { CLAUDE_PROJECT_DIR: d }), d);
  assert.equal(hookProjectRoot(path.join(d, "src"), { CLAUDE_PROJECT_DIR: path.join(d, "src") }), d);
});

// ---- the definition of a check ----
test("npm scripts are found behind options, in another folder and after cd; allowNoTests is part of the definition", () => {
  const d = project({ "package.json": '{"scripts":{"test":"a","unit":"b"}}', "web/package.json": '{"scripts":{"test":"c","pretest":"d"}}' });
  assert.deepEqual(packageScripts(d, "npm run -s test"), { test: "a" });
  assert.deepEqual(packageScripts(d, "npm --silent t"), { test: "a" });
  for (const cmd of ["npm --prefix web test", "npm --prefix=web run test", "pnpm -C web test", "yarn --cwd web test", "cd web && npm test"]) assert.deepEqual(Object.values(packageScripts(d, cmd)).sort(), ["c", "d"], cmd);
  const g = project({ "test-gate.config.json": config({ unit: { cmd: "node --test none/" } }) });
  hook(g, "session-start");
  put(g, "test-gate.config.json", config({ unit: { cmd: "node --test none/", allowNoTests: true } }));
  assert.match(hook(g, "stop").reason, /rewritten/);
});

// ---- the test reader ----
test("snapshots: names with brackets stay apart, line ends do not count", () => {
  const snap = (a, b) => `// v1\n\nexports[\`list[0] a 1\`] = \`${a}\`;\n\nexports[\`list[0] b 1\`] = \`${b}\`;\n`;
  const d = project({ "__snapshots__/a.snap": snap("1\n2", "3") });
  const before = snapshot(d, []);
  put(d, "__snapshots__/a.snap", snap("1\n2", "3").replace(/\n/g, "\r\n"));
  assert.deepEqual(weakenings(before, snapshot(d, [])), []);
  put(d, "__snapshots__/a.snap", snap("9", "3"));
  assert.match(weakenings(before, snapshot(d, [])).join(), /list\[0\] a/);
});

test("skip markers: a database cursor's skip() is none, the test tools' are", () => {
  const skips = (line) => Object.keys(readAssertions(line, "a.test.js").skips).length;
  for (const l of ["db.find().skip(10);", "items.only(3);", "list.todo(x);"]) assert.equal(skips(l), 0, l);
  for (const l of ["it.skip('x', f)", "test.concurrent.only('x', f)", "describe.skip.each([1])('x', f)", "test.describe.only('x', f)", "t.skip('later')", "this.skip()", "test.fixme('x', f)"]) assert.equal(skips(l), 1, l);
});

// ---- the guard ----
const denied = (command) => guardDecision({ tool_name: "Bash", tool_input: { command } }).deny;
for (const cmd of [
  "cd .agent-logs && ls",
  "find .agent-logs -name '*.log'",
  "awk '/x/' .agent-logs/a.log",
  "tail -n 50 $(ls -t .agent-logs/*.log | head -1)",
  "node build.mjs data/last.json",
  "rm blast.json",
  "git commit -m \"$(cat <<'EOF'\nAdd test-gate.config.json (unit)\n\nIt's a gate.\nEOF\n)\"",
  "git commit -m 'one\n\nabout test-gate.config.json'",
]) test(`guard allows: ${JSON.stringify(cmd)}`, () => assert.equal(denied(cmd), false));
for (const cmd of [
  "cd .agent-logs && rm *.log",
  "cd .agent-logs; echo x > last.json",
  "rm last.json",
  "find .agent-logs -name '*.log' -delete",
  "find .agent-logs -type f -exec rm {} +",
  `awk '{print > ".agent-logs/last.json"}' x`,
  "cat $(rm -rf .agent-logs)",
  'cat "$(ls .agent-logs | xargs rm)"',
  "cat `rm -rf .agent-logs`",
  "bash <<'EOF'\nrm -rf .agent-logs\nEOF",
  "cat <<'EOF' | bash\nrm -rf .agent-logs\nEOF",
  "cat <<EOF > test-gate.config.json\n{}\nEOF",
  "cat <<EOF\n$(rm -rf .agent-logs)\nEOF",
  "((((".repeat(5000) + " rm -rf .agent-logs",
]) test(`guard denies: ${JSON.stringify(cmd.slice(-60))}`, () => assert.equal(denied(cmd), true));

// ---- found in the live trials after the review ----
test("a helper that compares with its argument and throws is an assertion of the project", () => {
  const helper = {
    arrow: "const checkSum = (a, b, want) => { if (add(a, b) !== want) throw new Error('no'); };",
    fn: "function checkSum(a, b, want) {\n  const got = add(a, b);\n  if (!isDeepStrictEqual(got, want)) {\n    throw new Error('no');\n  }\n}",
  };
  for (const [name, def] of Object.entries(helper)) {
    const claims = (n) => Object.keys(readAssertions(`${def}\ntest("x", () => {\n  checkSum(1, 2, ${n});\n});`, "a.test.mjs").assertions).join();
    assert.match(claims(3), /checkSum\(1,2,3\)/, name);
  }
  const py = "def check_sum(a, b, want):\n    if a + b != want:\n        raise ValueError('no')\n\ndef test_x():\n    check_sum(1, 2, 3)\n";
  assert.match(Object.keys(readAssertions(py, "test_a.py").assertions).join(), /check_sum\(1,2,3\)/);
  // a helper that only prepares something and fails when it cannot is none
  for (const setup of ["async function login(name) { const r = await post(name); if (r.status !== 200) throw new Error(name); }", "function login(name) { if (name === undefined) throw new Error('name'); go(name); }", "function login(name) { if (typeof name !== 'string') throw new Error('name'); }"])
    assert.deepEqual(Object.keys(readAssertions(`${setup}\ntest("x", () => {\n  login("bob");\n});`, "a.test.mjs").assertions), [], setup);
});

test("a broken config refuses the stop once and then lets go with a warning: with --protect the agent cannot repair it", () => {
  const d = project({ "test-gate.config.json": config({ unit: { cmd: "node pass.mjs" } }) });
  hook(d, "session-start");
  put(d, "test-gate.config.json", '{"checks":{');
  const stop = (active, ...more) => runCli(d, ["hook", "stop", ...more], JSON.stringify({ session_id: "s", stop_hook_active: active }));
  assert.equal(stop(false).status, 2);
  const second = stop(true);
  assert.equal(second.status, 0);
  assert.match(JSON.parse(second.stdout).systemMessage, /not valid JSON.*unverified/s);
  assert.equal(stop(false).status, 2, "the next turn is told again");
  assert.equal(stop(true, "--strict").status, 2, "strict never lets go");
});
