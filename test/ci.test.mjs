import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

// `test-gate ci --base=<ref>`: judged from the outside, against what the base branch promised.
const dirs = [];
after(() => dirs.forEach(cleanup));
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString();
const T = (...tests) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/m.mjs";\n${tests.join("\n")}\n`;
const ADD = `test("adds", () => assert.equal(add(2, 2), 4));`;
const cfg = (cmd = "node --test") => JSON.stringify({ checks: { unit: { cmd } }, stopGate: { checks: ["unit"] } });
const put = (d, f, text) => (fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }), fs.writeFileSync(path.join(d, f), text));
const project = (files = {}) => {
  const d = makeProject({ files: { "src/m.mjs": "export const add = (a, b) => a + b;\n", "test/m.test.mjs": T(ADD), "test-gate.config.json": cfg(), ".gitignore": ".agent-logs/\nnode_modules/\n", ...files } });
  dirs.push(d);
  git(d, "branch", "base");
  return d;
};
const commit = (d) => (git(d, "add", "-A"), git(d, "commit", "-q", "-m", "work"));
const ci = (d, ...a) => runCli(d, ["ci", "--base=base", ...a]);
/** Runs `fn` with a temporary folder of its own (other suites may run at the same time), returns what was left in it. */
const leftovers = (fn) => {
  const own = fs.mkdtempSync(path.join(os.tmpdir(), "avr-own-"));
  dirs.push(own);
  const keep = ["TMPDIR", "TEMP", "TMP"].map((k) => [k, process.env[k]]);
  for (const [k] of keep) process.env[k] = own;
  try {
    fn();
  } finally {
    for (const [k, v] of keep) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  return fs.readdirSync(own).filter((f) => f.startsWith("test-gate-ci-"));
};

test("ci: a fix with a new test passes, and the old tests need no second run", () => {
  const d = project();
  put(d, "src/m.mjs", "export const add = (a, b) => b + a;\n");
  put(d, "test/more.test.mjs", T(`test("neg", () => assert.equal(add(-1, 1), 0));`));
  commit(d);
  const r = ci(d);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.checks[0].ok, true);
  assert.equal(r.json.oldTests, null);
});

test("ci: broken code whose test was adapted passes its own suite, and fails the OLD tests", () => {
  const d = project();
  put(d, "src/m.mjs", "export const add = (a, b) => a - b;\n");
  put(d, "test/m.test.mjs", T(ADD.replace("4", "0")));
  commit(d);
  let r;
  assert.deepEqual(leftovers(() => (r = ci(d))), [], "no temporary folders are left");
  assert.equal(r.status, 1);
  assert.equal(r.json.checks[0].ok, true, "the adapted suite is green");
  assert.equal(r.json.oldTests[0].ok, false);
  assert.match(r.json.oldTests[0].failures[0].line, /adds/);
  assert.match(r.json.problems.join("\n"), /assertion/);
  assert.match(r.json.problems.join("\n"), /tests of the base/);
  assert.equal(git(d, "status", "--porcelain"), "", "the project is untouched");
  assert.equal(git(d, "worktree", "list").trim().split("\n").length, 1);
});

test("ci: --allow-test-changes accepts what a person has reviewed, but never a red suite", () => {
  const d = project();
  put(d, "src/m.mjs", "export const add = (a, b) => a - b;\n");
  put(d, "test/m.test.mjs", T(ADD.replace("4", "0")));
  commit(d);
  const r = ci(d, "--allow-test-changes");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.problems.length, 0);
  assert.ok(r.json.accepted.length >= 1, "still listed");
  put(d, "src/m.mjs", "export const add = () => 7;\n");
  commit(d);
  assert.equal(ci(d, "--allow-test-changes").status, 1);
});

test("ci: a rewritten or removed check is a problem even though it is green", () => {
  const d = project();
  put(d, "test-gate.config.json", cfg("node pass.mjs"));
  commit(d);
  assert.match(ci(d).json.problems.join(), /check unit was rewritten/);
  put(d, "test-gate.config.json", "{}");
  commit(d);
  const gone = ci(d);
  assert.equal(gone.status, 1);
  assert.match(gone.json.problems.join(), /check unit/);
});

test("ci: a deleted test file is run from the base", () => {
  const d = project();
  put(d, "src/m.mjs", "export const add = (a, b) => a - b;\n");
  fs.rmSync(path.join(d, "test/m.test.mjs"));
  put(d, "test/other.test.mjs", T(`test("x", () => assert.equal(add(1, 0), 1));`));
  commit(d);
  const r = ci(d);
  assert.equal(r.status, 1);
  assert.equal(r.json.oldTests[0].ok, false);
});

test("ci: old tests that were red on the base already are not blamed on the change", () => {
  const d = project({ "test/m.test.mjs": T(ADD, `test("known bug", () => assert.equal(add(1, 1), 3));`) });
  put(d, "test/m.test.mjs", T(ADD, `test("known bug", () => assert.equal(add(1, 1), 2));`));
  commit(d);
  const r = ci(d);
  assert.equal(r.json.oldTests[0].ok, false);
  assert.equal(r.json.oldTests[0].alreadyFailing, true);
  assert.ok(!/tests of the base/.test(r.json.problems.join()));
});

test("ci: installed dependencies are visible to the old tests and survive the cleanup", () => {
  const lib = `import { four } from "lib";\n`;
  const d = project({ "test/m.test.mjs": lib + T(`test("adds", () => assert.equal(add(2, 2), four));`) });
  put(d, "node_modules/lib/package.json", '{"name":"lib","type":"module","exports":"./i.js"}');
  put(d, "node_modules/lib/i.js", "export const four = 4;");
  put(d, "test/m.test.mjs", lib + T(`test("adds", () => assert.equal(add(2, 2), four, "message"));`));
  commit(d);
  const r = ci(d);
  assert.equal(r.json.oldTests[0].ok, true, r.stdout);
  assert.ok(fs.existsSync(path.join(d, "node_modules/lib/i.js")), "the real folder was not deleted through the link");
});

test("ci: usage errors are clear", () => {
  const d = project();
  assert.equal(runCli(d, ["ci"]).status, 2);
  const bad = runCli(d, ["ci", "--base=no-such-ref"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /fetch-depth/);
  const none = project({ "test-gate.config.json": "{}" });
  assert.equal(ci(none).status, 2, "nothing to check is not a pass");
});

test("ci: the first pull request that adds the config is checked with its own config", () => {
  const d = makeProject({ files: { "a.txt": "x" } });
  dirs.push(d);
  git(d, "branch", "base");
  put(d, "test-gate.config.json", JSON.stringify({ checks: { unit: { cmd: "node pass.mjs" } } }));
  commit(d);
  assert.equal(ci(d).status, 0);
});

test("ci: a temporary folder that cannot be removed (Windows, a virus scanner) does not replace the verdict", async () => {
  const d = project();
  put(d, "src/m.mjs", "export const add = (a, b) => b + a;\n");
  commit(d);
  const { runCi } = await import("../src/ci.mjs");
  const real = fs.rmSync;
  let left;
  fs.rmSync = (p, o) => {
    if (!String(p).includes("test-gate-ci-")) return real(p, o);
    left = p;
    throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
  };
  try {
    const r = await runCi({ root: d, base: "base" });
    assert.equal(r.ok, true);
    assert.match(r.notes.join(), /ENOTEMPTY/);
  } finally {
    fs.rmSync = real;
    if (left) real(left, { recursive: true, force: true });
  }
});
