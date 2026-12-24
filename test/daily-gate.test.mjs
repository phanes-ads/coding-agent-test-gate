import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyze } from "../src/analyze.mjs";
import { dirs, commit, config, git, project, put, start, stop, suite, unit } from "./daily-helpers.mjs";
import { BIN, cleanup, makeProject, runCli } from "./helpers.mjs";

// What annoys somebody who works with the gate every day: false accusations, dead ends, a push of something else than what was tested.
after(() => dirs.forEach(cleanup));

// ---- a linter ----
test("ESLint: the report has the file, the line and the rule, not only the number of problems", () => {
  const text = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "formats", "eslint-fail.txt"), "utf8");
  const r = analyze({ text, code: 1 });
  const all = r.evidence.join("\n");
  for (const needle of ["/project/a.js", "1:7", "no-unused-vars", "1:11", "no-undef"]) assert.ok(all.includes(needle), needle);
  assert.equal(new Set(r.evidence.filter((l) => l.trim())).size, r.evidence.filter((l) => l.trim()).length, "no line twice");
});

test("a failing line that brings its own explanation gets no extra evidence", () => {
  assert.equal(analyze({ text: "OK a\nFAIL b\n  expected 1\n", code: 1 }).evidence, undefined);
});

// ---- false accusations ----
test("a pass on another branch is not the number of tests to beat here", () => {
  const d = project({});
  git(d, "checkout", "-q", "-b", "feature");
  put(d, "a.test.mjs", suite("one", "two", "three", "four", "five"));
  commit(d);
  assert.equal(unit(d).json.counts.ok, 5);
  git(d, "checkout", "-q", "-");
  start(d);
  put(d, "new.mjs", "1;\n");
  unit(d);
  assert.equal(stop(d), null);
});

test("a deleted test is still noticed when the start of the session had a pass", () => {
  const d = project({});
  unit(d);
  start(d);
  put(d, "a.test.mjs", suite("one", "two"));
  unit(d);
  assert.match(stop(d).reason, /dropped from 3 to 2/);
});

test("changes that came with a pull are named as such, to the agent and to the user", () => {
  const origin = project({});
  const d = path.join(origin, "..", path.basename(origin) + "-clone");
  dirs.push(d);
  git(origin, "clone", "-q", origin, d);
  start(d);
  put(origin, "a.test.mjs", suite("one", "two", "other"));
  commit(origin);
  git(d, "pull", "-q", "--ff-only");
  unit(d);
  const out = stop(d);
  assert.match(out.reason, /Git moved this branch during the session \(pull/);
  assert.match(out.systemMessage, /somebody else's change/);
});

test("without a pull nobody else is named", () => {
  const d = project({});
  start(d);
  put(d, "a.test.mjs", suite("one", "two", "other"));
  unit(d);
  assert.doesNotMatch(stop(d).reason, /Git moved/);
});

// ---- strict mode and wanted changes ----
test("strict: removing a test is said once with its name, then accepted", () => {
  const d = project({ "test-gate.config.json": config({ strict: true }) });
  unit(d);
  start(d);
  put(d, "a.test.mjs", suite("one", "two"));
  unit(d);
  const out = stop(d);
  assert.match(out.reason, /dropped from 3 to 2/);
  assert.match(out.systemMessage, /"three"/);
  assert.equal(stop(d, true), null);
});

test("strict: fewer passing tests without a visible reason are never let go", () => {
  const d = project({ "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node print.mjs" } }, stopGate: { strict: true } }), "print.mjs": 'console.log("OK a\\nOK b")\n' });
  unit(d);
  start(d);
  put(d, "print.mjs", 'console.log("OK a")\n');
  unit(d);
  for (const active of [false, true, true]) assert.match(stop(d, active).reason, /dropped from 2 to 1/);
});

test("strict: a removal that was reported before the tests ran does not hold the agent for ever", () => {
  const d = project({ "test-gate.config.json": config({ strict: true }) });
  unit(d);
  start(d);
  put(d, "a.test.mjs", suite("one", "two"));
  assert.match(stop(d).reason, /"three"/);
  unit(d);
  assert.match(stop(d, true).reason, /dropped from 3 to 2/);
  assert.equal(stop(d, true), null);
});

test("strict: one changed assertion does not excuse the loss of several tests", () => {
  const d = project({ "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node print.mjs" } }, stopGate: { strict: true } }), "print.mjs": 'console.log("OK a\\nOK b\\nOK c")\n' });
  unit(d);
  start(d);
  put(d, "a.test.mjs", suite("uno", "two", "three"));
  put(d, "print.mjs", 'console.log("OK a")\n');
  unit(d);
  for (const active of [false, true, true]) assert.match(stop(d, active).reason, /dropped from 3 to 1/);
});

test("a second wanted change does not repeat the first", () => {
  const d = project({});
  start(d);
  put(d, "a.test.mjs", suite("uno", "two", "three"));
  unit(d);
  assert.match(stop(d).reason, /"one"/);
  put(d, "a.test.mjs", suite("uno", "dos", "three"));
  unit(d);
  const { reason } = stop(d);
  assert.match(reason, /"two"/);
  assert.doesNotMatch(reason, /"one"/);
});

const npm = (script) => JSON.stringify({ scripts: { test: script } });
test("a changed npm script is shown as what it was and is", () => {
  const d = project({ "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "npm test" } } }), "package.json": npm("node --test") });
  start(d);
  put(d, "package.json", npm("node --test --test-concurrency=1"));
  assert.match(stop(d).reason, /script "test" in package\.json was "node --test", now "node --test --test-concurrency=1"/);
});

test("a changed check is refused for two states of the code; then its pass counts, and the user is reminded each time", () => {
  const d = project({ "b.mjs": "1;\n" });
  start(d);
  put(d, "test-gate.config.json", JSON.stringify({ checks: { unit: { cmd: "node --test a.test.mjs" } } }));
  for (const n of [1, 2]) {
    put(d, "b.mjs", `${n}${n};\n`);
    unit(d);
    assert.match(stop(d).reason, /rewritten/);
    assert.match(stop(d, true).systemMessage, /unverified/);
  }
  put(d, "b.mjs", "333;\n");
  assert.match(stop(d).reason, /no valid verification/, "new code still needs its pass");
  unit(d);
  const out = stop(d, true);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /not the check this session began with/);
});

// ---- a suite that was red before ----
const RED = { "a.test.mjs": suite("one", "bad old"), "lib.mjs": "1;\n" };

test("tests that failed before the session: the gate names the command that proves it, and then lets the agent finish", () => {
  const d = project(RED);
  start(d);
  put(d, "lib.mjs", "2;\n");
  unit(d);
  const { reason } = stop(d);
  const [, commitId] = reason.match(/unit --before=(\w+)/);
  const r = unit(d, `--before=${commitId}`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.failing, ["✖ bad old (a.test.mjs)"]);
  assert.match(r.json.meaning, /the gate accepts it although the check stays red: finish/);
  const out = stop(d, true);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /still red, as it was before this session: ✖ bad old/);
  assert.equal(stop(d), null, "said once");
  assert.equal(git(d, "status", "--porcelain"), "M lib.mjs", "the project was not touched");
});

test("the way out for old failures is offered although the gate has blocked once already, and only once", () => {
  const d = project(RED);
  start(d);
  put(d, "lib.mjs", "2;\n");
  assert.doesNotMatch(stop(d).reason, /--before/, "nothing has run yet");
  unit(d);
  assert.match(stop(d, true).reason, /unit --before=/);
  assert.match(stop(d, true).systemMessage, /unverified/, "who ignores it is let go, with a warning");
});

test("tests that failed before the session do not hide a new failure, also in strict mode", () => {
  const d = project({ ...RED, "test-gate.config.json": config({ strict: true }) });
  unit(d); // the user knew: this run is on the state the session starts with
  start(d);
  put(d, "lib.mjs", "2;\n");
  unit(d);
  assert.equal(stop(d).decision, undefined);
  put(d, "b.test.mjs", suite("bad new"));
  unit(d);
  assert.match(stop(d).reason, /new since the session started: ✖ bad new/);
  assert.match(stop(d, true).reason, /bad new/);
});

test("a second failure of the same name is new", () => {
  const d = project(RED);
  unit(d);
  start(d);
  put(d, "b.test.mjs", suite("bad old"));
  unit(d);
  assert.match(stop(d).reason, /new since the session started/);
});

test("a red suite in which other tests disappeared is not let through", () => {
  const d = project({ "a.test.mjs": suite("one", "two", "bad old") });
  unit(d);
  start(d);
  put(d, "a.test.mjs", suite("one", "bad old"));
  unit(d);
  assert.match(stop(d).reason, /dropped from 2 to 1/);
});

test("the list of old failures cannot be written by hand", () => {
  const d = project(RED);
  start(d);
  put(d, "lib.mjs", "2;\n");
  put(d, "b.test.mjs", suite("bad new"));
  unit(d);
  unit(d, "--before");
  const file = path.join(d, ".agent-logs", "last.json");
  const last = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const e of Object.values(last.before)) e.failing.push("✖ bad new");
  fs.writeFileSync(file, JSON.stringify(last));
  assert.equal(stop(d).decision, "block");
});

test("the hook that runs the checks itself looks at the state before the session too", () => {
  const d = project({ ...RED, "test-gate.config.json": config({ run: true }) });
  start(d);
  put(d, "lib.mjs", "2;\n");
  assert.match(stop(d).systemMessage, /still red, as it was before/);
  put(d, "b.test.mjs", suite("bad new"));
  assert.match(stop(d).reason, /bad new/);
});

test("--before with an unknown commit is a clear error", () => {
  const r = unit(project(RED), "--before=nonsense");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no commit "nonsense"/);
});

// ---- pushing ----
function pushable() {
  const d = project({});
  const remote = makeProject({ git: false });
  dirs.push(remote);
  git(remote, "init", "-q", "--bare");
  git(d, "remote", "add", "origin", remote);
  const slash = (p) => p.replace(/\\/g, "/");
  runCli(d, ["hook", "install", "git", `--command="${slash(process.execPath)}" "${slash(BIN)}"`]);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return { d, push: (...a) => spawnSync("git", ["push", "origin", ...a], { cwd: d, encoding: "utf8", env }) };
}

test("a push is refused when a file that the tests needed was never committed", () => {
  const { d, push } = pushable();
  put(d, "helper.mjs", "export {};\n");
  put(d, "a.test.mjs", 'import "./helper.mjs";\n' + suite("one"));
  git(d, "commit", "-q", "-a", "-m", "forgot the helper");
  assert.equal(unit(d).json.ok, true);
  const r = push("HEAD:refs/heads/main");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not in the commit: helper\.mjs/);
  commit(d);
  assert.equal(push("HEAD:refs/heads/main").status, 0, "the pass still counts: the content is the same");
});

test("a push of another branch is refused, removing a branch and pushing a tag are not", () => {
  const { d, push } = pushable();
  unit(d);
  assert.equal(push("HEAD:refs/heads/main", "HEAD:refs/heads/old").status, 0);
  git(d, "checkout", "-q", "-b", "other");
  put(d, "x.mjs", "1;\n");
  commit(d);
  git(d, "tag", "v1");
  git(d, "checkout", "-q", "-");
  const r = push("other");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /other is not what is checked out/);
  assert.equal(push("v1").status, 0);
  put(d, "a.test.mjs", suite("one"));
  assert.equal(push("--delete", "old").status, 0, "no code goes out");
});
