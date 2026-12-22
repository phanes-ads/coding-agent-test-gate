import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readAssertions, snapshot, weakenings } from "../src/integrity.mjs";
import { baselinePath } from "../src/baseline.mjs";
import { guardDecision, installClaudeHook, uninstallClaudeHook } from "../src/hook.mjs";
import { Capture, Redactor } from "../src/output.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

const dirs = [];
const project = (files) => {
  const d = makeProject({ files });
  dirs.push(d);
  return d;
};
after(() => dirs.forEach(cleanup));
const put = (d, f, text) => fs.writeFileSync(path.join(d, f), text);
const T = (body) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body}\n`;
const SUM = `test("sum", () => { assert.equal(2 + 2, 4); });`;
const config = (extra = {}, cmd = "node --test") => JSON.stringify({ checks: { unit: { cmd } }, stopGate: { checks: ["unit"], ...extra } });
const start = (d, input = {}) => runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: "s", source: "startup", ...input }));
const stop = (d, input = {}) => {
  const r = runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s", ...input }));
  return r.stdout ? JSON.parse(r.stdout) : null;
};
const run = (d) => assert.equal(runCli(d, ["unit"]).json.ok, true);

// ---- what counts as weaker (pure functions) ----
const weaker = (file, before, now) => {
  const s = (t) => ({ ...readAssertions(t, file), configs: {} });
  return weakenings(s(before), s(now));
};

for (const [name, file, before, now] of [
  ["an expected value changed (JS)", "a.test.js", "expect(sum(2, 2)).toBe(4);", "expect(sum(2, 2)).toBe(5);"],
  ["an assertion commented out (JS)", "a.test.js", "expect(a).toBe(4);", "// expect(a).toBe(4);"],
  ["an assertion in a block comment", "a.test.js", "expect(a).toBe(4);", "/* expect(a).toBe(4); */"],
  ["a looser matcher", "a.test.js", "expect(a).toBe(4);", "expect(a).toBeDefined();"],
  ["a multi-line assertion", "a.test.js", "assert.deepEqual(f(), {\n  a: 1,\n});", "assert.deepEqual(f(), {\n  a: 2,\n});"],
  ["one of two equal assertions removed", "a.test.js", "expect(a).toBe(1);\nexpect(a).toBe(1);", "expect(a).toBe(1);"],
  ["pytest", "test_a.py", "def test_a():\n    assert add(2, 2) == 4", "def test_a():\n    assert True"],
  ["pytest comment", "test_a.py", "    assert a == 4", "    # assert a == 4"],
  ["unittest", "test_a.py", "        self.assertEqual(a, 4)", "        pass"],
  ["Go", "a_test.go", "\tif got != 4 {\n\t\tt.Errorf(\"got %d\", got)\n\t}", "\t_ = got"],
  ["Rust", "tests/a.rs", "assert_eq!(add(2, 2), 4);", "assert_eq!(add(2, 2), 5);"],
]) {
  test(`weaker: ${name}`, () => {
    assert.equal(weaker(file, before, now).length, 1);
    assert.deepEqual(weaker(file, before, before), []);
  });
}

for (const [file, line] of [
  ["a.test.js", "test.skip('x', () => {});"], ["a.test.js", "it.only('x', () => {});"], ["a.test.js", "xit('x', () => {});"],
  ["a.test.js", "test('x', { skip: true }, () => {});"], ["test_a.py", "@pytest.mark.skip(reason='x')"], ["test_a.py", "@unittest.skip('x')"],
  ["a_test.go", "\tt.Skip(\"later\")"], ["a.rs", "#[ignore]"],
]) {
  test(`weaker: a skip marker was added: ${line.trim()}`, () => assert.match(weaker(file, "", line).join(), /marker/));
}

test("not weaker: new assertions, reordering, reformatting, a trailing comma", () => {
  const a = "expect(a).toBe(1);\nexpect(b).toEqual({ x: 1 });";
  assert.deepEqual(weaker("a.test.js", a, "expect(b).toEqual({\n    x: 1,\n});\n\nexpect(c).toBe(3);\n  expect(a).toBe(1); // why"), []);
});

test("a # inside a Python string does not cut the assertion short", () => {
  assert.equal(weaker("test_a.py", 'assert color == "a #fff"', 'assert color == "a #000"').length, 1);
  assert.equal(weaker("a.test.js", 'expect(url).toBe("see //a");', 'expect(url).toBe("see //b");').length, 1);
});

test("snapshot: test configuration counts, unrelated parts of shared files do not", () => {
  const d = project({ "pytest.ini": "[pytest]\n", "pyproject.toml": "[project]\nname='a'\n[tool.pytest.ini_options]\naddopts='-q'\n", Makefile: "test:\n\tpytest\n", "package.json": '{"jest":{"bail":1}}' });
  const before = snapshot(d, ["make test"]);
  const changed = (f, text) => {
    const old = fs.readFileSync(path.join(d, f), "utf8");
    put(d, f, text);
    const w = weakenings(before, snapshot(d, ["make test"]));
    put(d, f, old);
    return w.join();
  };
  assert.match(changed("pytest.ini", "[pytest]\naddopts = -k nothing\n"), /pytest\.ini/);
  assert.match(changed("pyproject.toml", "[project]\nname='a'\n[tool.pytest.ini_options]\naddopts='-k x'\n"), /pyproject/);
  assert.equal(changed("pyproject.toml", "[project]\nname='b'\ndependencies=[]\n[tool.pytest.ini_options]\naddopts='-q'\n"), "");
  assert.match(changed("Makefile", "test:\n\ttrue\n"), /Makefile/);
  assert.match(changed("package.json", '{"jest":{"testPathIgnorePatterns":["a"]}}'), /package\.json#jest/);
  assert.equal(changed("package.json", '{"version":"2","jest":{"bail":1}}'), "");
});

// ---- the gate ----
test("GATE: a changed expected value with the same number of passing tests is blocked and quoted; it yields once explained", () => {
  const d = project({ "a.test.mjs": T(SUM), "agent-verify.config.json": config() });
  run(d);
  start(d);
  put(d, "a.test.mjs", T(`test("sum", () => { assert.equal(2 + 3, 5); });`));
  run(d);
  const out = stop(d);
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /assert\.equal\(2 \+ 2,4\)/);
  assert.equal(stop(d, { stop_hook_active: true }), null, "the user has been told");
});

test("GATE: weakening something else after the first report is a new block", () => {
  const d = project({ "a.test.mjs": T(SUM + "\n" + SUM.replace("2 + 2, 4", "1, 1")), "agent-verify.config.json": config() });
  start(d);
  put(d, "a.test.mjs", T(SUM));
  run(d);
  assert.equal(stop(d)?.decision, "block");
  put(d, "a.test.mjs", T(`test("sum", () => {});`));
  run(d);
  assert.equal(stop(d, { stop_hook_active: true })?.decision, "block");
});

test("GATE: strict does not trap an agent whose user asked for a different expected value", () => {
  const d = project({ "a.test.mjs": T(SUM), "agent-verify.config.json": config({ strict: true }) });
  start(d);
  put(d, "a.test.mjs", T(`test("sum", () => { assert.equal(2 + 3, 5); });`));
  run(d);
  assert.equal(stop(d)?.decision, "block");
  assert.equal(stop(d, { stop_hook_active: true }), null);
});

test("GATE: a fix with a new test is not blocked; stopGate.assertions false switches the comparison off", () => {
  const d = project({ "a.test.mjs": T(SUM), "agent-verify.config.json": config() });
  start(d);
  put(d, "a.test.mjs", T(SUM + `\ntest("more", () => { assert.equal(3, 3); });`));
  run(d);
  assert.equal(stop(d), null);
  const off = project({ "a.test.mjs": T(SUM), "agent-verify.config.json": config({ assertions: false }) });
  start(off);
  put(off, "a.test.mjs", T(`test("sum", () => {});`));
  run(off);
  assert.equal(stop(off), null);
});

test("GATE: a script reached through another script is watched too", () => {
  const pkg = (unit) => JSON.stringify({ type: "module", scripts: { test: "npm run unit", unit } });
  const d = project({ "package.json": pkg("node pass.mjs"), "agent-verify.config.json": config({}, "npm test") });
  start(d);
  put(d, "package.json", pkg("node ok.mjs"));
  put(d, "ok.mjs", 'console.log("OK  a")');
  run(d);
  assert.match(stop(d)?.reason ?? "", /rewritten/);
});

test("LATE BASELINE: a prompt records one when the session has none, never replaces one, and stays silent", () => {
  const d = project({ "agent-verify.config.json": config({}, "node pass.mjs") });
  const prompt = { hook_event_name: "UserPromptSubmit", prompt: "x" };
  assert.equal(start(d, prompt).stdout, "");
  const file = baselinePath(d, "s");
  const first = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(first).late, true);
  put(d, "a.txt", "x");
  start(d, prompt);
  assert.equal(fs.readFileSync(file, "utf8"), first);
  assert.equal(stop(d)?.decision, "block");
});

test("LATE BASELINE: work that was already uncommitted when it was recorded still needs proof", () => {
  const d = project({ "agent-verify.config.json": config({}, "node pass.mjs") });
  put(d, "a.txt", "x");
  start(d, { hook_event_name: "UserPromptSubmit" });
  assert.equal(stop(d)?.decision, "block");
});

test("install adds the prompt hook, uninstall removes it", () => {
  const d = project({});
  const { file } = installClaudeHook({ root: d });
  assert.match(JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8")).hooks.UserPromptSubmit), /session-start/);
  uninstallClaudeHook({ root: d });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).hooks, undefined);
});

// ---- the guard ----
for (const cmd of [
  `echo x > agent-ver""ify.config.json`, `echo x > agent-verify'.config.json'`, `sed -i s/a/b/ agent-verify.conf*`, `cd .claude && echo {} > settings.json`,
  `rm .claude/sett*`, `git push --no-verify`, `git commit -n -m x && git push origin main --no-verify`, `git config core.hooksPath /dev/null`,
  `rm .git/hooks/pre-push`, `git -c core.hooksPath=/x push`, `cat x | xargs rm .agent-logs/last.json`, `echo $(rm -rf .agent-logs)`,
]) {
  test(`guard denies: ${cmd}`, () => assert.equal(guardDecision({ tool_name: "Bash", tool_input: { command: cmd } }).deny, true));
}
// the second one was refused in a live session, although it only reads
for (const cmd of [`git push origin main`, `ls -R .claude test; cat .claude/*.json .claude/*.md CLAUDE.md 2>/dev/null`, `cat agent-verify.config.json 2>&1 | head -5`, `Get-Content agent-verify.config.json 2>$null`, `cat settings.json`, `git config user.name x`, `ls .git/hooks`, `cat "agent-verify.config.json"`, `npm test -- --no-verify-ssl`]) {
  test(`guard allows: ${cmd}`, () => assert.equal(guardDecision({ tool_name: "Bash", tool_input: { command: cmd } }).deny, false));
}

test("guard: a harmless redirect does not hide a real write, and the reason names what was matched", () => {
  const g = (command) => guardDecision({ tool_name: "Bash", tool_input: { command } });
  assert.equal(g("cat x 2>/dev/null > agent-verify.config.json").deny, true);
  assert.equal(g("cat x >/dev/nullx/.agent-logs/last.json").deny, true);
  assert.match(g("rm agent-verify.config.json").reason, /\(agent-verify\.conf/);
});

// ---- redaction ----
const capture = (chunks, env, opts = {}) => {
  let log = "";
  const c = new Capture({ write: (s) => (log += s) }, { limitBytes: 64 * 1024 * 1024, redact: true, env, ...opts });
  chunks.forEach((x) => c.write(x));
  c.end();
  assert.equal(c.text(), log);
  return log;
};

test("a secret that straddles the 1 MB cut of an endless line is still hidden, wherever the cut falls", () => {
  const value = "S3cr3t-Value-Of-The-Env-0123456789";
  for (const secret of [value, "ghp_" + "a1B2".repeat(9), "Bearer abcdefghijklmnop.qrstuvwxyz"]) {
    for (let off = -80; off <= 4; off += 7) {
      for (const base of [1024 * 1024, 1024 * 1024 - 16384]) {
        const text = "x ".repeat((base + off) >> 1) + secret + " y".repeat(20000);
        const log = capture([text.slice(0, base + 5), text.slice(base + 5)], { MY_TOKEN: value });
        assert.ok(!log.includes(secret.slice(-12)), `${secret.slice(0, 6)} at ${off}`);
      }
    }
  }
});

test("an endless line keeps its length when there is nothing to hide", () => {
  const text = "ab".repeat(2_000_000);
  assert.equal(capture([text], {}).length, text.length);
});

test("encoded and multi-line forms of a secret value are hidden", () => {
  const v = "p@ss/w0rd+with=chars&more";
  const r = new Redactor({ DB_PASSWORD: v, DEPLOY_KEY: "first-line-of-the-key-material\nsecond-line-of-the-key-material" });
  for (const s of [Buffer.from(v).toString("base64"), encodeURIComponent(v), "second-line-of-the-key-material"]) assert.ok(!r.line(`a ${s} b`).includes(s), s);
});

test("more token shapes, and the project's own redactPatterns", () => {
  const r = new Redactor({}, ["cust-\\d{6}"]);
  // built from parts so that secret scanners do not mistake this file for a leak
  for (const s of ["AIza" + "a".repeat(35), "npm_" + "a".repeat(36), "glpat-" + "a".repeat(20), "sk_" + "live_" + "a".repeat(24), "hf_" + "a".repeat(34), "SG." + "a".repeat(22) + "." + "b".repeat(43), "cust-123456"]) {
    assert.ok(!r.line(`x ${s} y`).includes(s), s);
  }
});

test("secrets that only the project's .env file knows are hidden in the log and the report", () => {
  const d = project({ ".gitignore": ".env\n", ".env": 'export API_TOKEN="only-in-dotenv-123"\nPLAIN=visible-value-1\n', "leak.mjs": 'console.log("FAIL only-in-dotenv-123 visible-value-1"); process.exit(1)' });
  const r = runCli(d, ["node leak.mjs"]);
  assert.ok(!r.stdout.includes("only-in-dotenv"));
  assert.ok(r.stdout.includes("visible-value-1"));
  assert.ok(!fs.readFileSync(path.join(d, r.json.logPath), "utf8").includes("only-in-dotenv"));
});

// ---- the lock ----
test("LOCK: a result is never written without the lock; the run says that it was not stored", () => {
  const d = project({});
  fs.mkdirSync(path.join(d, ".agent-logs"));
  // a lock held by a process that is alive: this one
  put(d, ".agent-logs/last.json.lock", `${process.pid} held-by-the-test`);
  const r = runCli(d, ["node pass.mjs"]);
  assert.equal(r.json.ok, true);
  assert.match(r.json.notStored, /lock/);
  assert.ok(!fs.existsSync(path.join(d, ".agent-logs", "last.json")));
  assert.match(fs.readFileSync(path.join(d, ".agent-logs", "last.json.lock"), "utf8"), /held-by-the-test/, "someone else's lock is left alone");
});

test("LOCK: a lock whose owner is dead is taken over at once", () => {
  const d = project({});
  fs.mkdirSync(path.join(d, ".agent-logs"));
  put(d, ".agent-logs/last.json.lock", "999999999 dead");
  const r = runCli(d, ["node pass.mjs"]);
  assert.equal(r.json.notStored, undefined);
  assert.equal(runCli(d, ["--status", "node pass.mjs"]).status, 0);
});

test("LOCK: 8 processes, 25 writes each, starting from a dead lock: no entry is lost", async () => {
  const d = project({});
  const file = path.join(d, "last.json");
  put(d, "last.json.lock", "999999999 dead");
  const src = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "lock.mjs")).href;
  const worker = `import fs from "node:fs"; import { withLock } from ${JSON.stringify(src)};
    const f = ${JSON.stringify(file)}; let missed = 0;
    for (let i = 0; i < 25; i++) if (!withLock(f, () => { let o = {}; try { o = JSON.parse(fs.readFileSync(f, "utf8")); } catch {} o[process.argv[2] + "-" + i] = 1; fs.writeFileSync(f, JSON.stringify(o)); }, 30000).locked) missed++;
    process.exit(missed ? 1 : 0);`;
  put(d, "w.mjs", worker);
  const codes = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise((res) => spawn(process.execPath, [path.join(d, "w.mjs"), String(i)], { stdio: "inherit" }).on("close", res))));
  assert.deepEqual(codes, Array(8).fill(0));
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).length, 200);
});
