import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { commit, config, dirs, git, project, put, start, stop, suite, unit } from "./daily-helpers.mjs";
import { cleanup } from "./helpers.mjs";

// Findings of a review: "it was red before" must never cover a failure of this session.
after(() => dirs.forEach(cleanup));

const cmd = (command, stopGate = {}) => JSON.stringify({ checks: { unit: { cmd: command } }, stopGate: { checks: ["unit"], ...stopGate } });
const HEAD = `import { test } from "node:test";\nimport assert from "node:assert/strict";\n`;
const PROOF = /still red, as it was before/;
/** The agent does what the gate tells it, up to the last answer. */
function finish(d) {
  unit(d);
  stop(d);
  const before = unit(d, `--before=${git(d, "rev-parse", "HEAD")}`);
  const end = stop(d, true);
  return { before: before.json, end, says: end.reason ?? end.systemMessage };
}

test("a suite that passed when the session started has no old failures", () => {
  const d = project({ "lib.mjs": "1;\n" });
  unit(d);
  start(d);
  put(d, "a.test.mjs", suite("one", "two", "bad three"));
  unit(d);
  const out = stop(d);
  assert.match(out.reason, /it passed when the session started, so this is new: ✖ bad three/);
  assert.doesNotMatch(out.reason, /--before/);
  assert.match(unit(d, "--before").json.meaning, /passed/);
});

const LIB = { "packages/lib/package.json": '{"name":"@w/lib","type":"module","main":"i.js"}', "packages/lib/i.js": "export const add = (a, b) => a + b;\n", "packages/app/a.test.mjs": `${HEAD}import { add } from "@w/lib";\ntest("adds", () => assert.equal(add(2, 3), 5));\n` };
test("workspaces: the old tests load the old code of a linked package", () => {
  const d = project({ "package.json": '{"private":true,"workspaces":["packages/*"]}', ...LIB });
  fs.mkdirSync(path.join(d, "node_modules", "@w"), { recursive: true });
  fs.mkdirSync(path.join(d, "node_modules", "other"));
  put(d, "node_modules/other/index.js", "keep");
  fs.symlinkSync(path.join(d, "packages", "lib"), path.join(d, "node_modules", "@w", "lib"), "junction");
  start(d);
  put(d, "packages/lib/i.js", "export const add = (a, b) => a - b;\n");
  const { before, says } = finish(d);
  assert.equal(before.ok, true, JSON.stringify(before));
  assert.match(says, /none of these failed before the session: ✖ adds/);
  assert.equal(fs.readFileSync(path.join(d, "node_modules/other/index.js"), "utf8"), "keep");
  assert.ok(fs.existsSync(path.join(d, "node_modules/@w/lib/i.js")));
});

const DIST = `${HEAD}test("adds", async () => assert.equal((await import("./dist/lib.mjs")).add(2, 3), 5));\n`;
for (const stopGate of [{}, { strict: true, run: true }]) {
  test(`a copy without the build output proves nothing ${JSON.stringify(stopGate)}`, () => {
    const d = project({ "a.test.mjs": DIST, ".gitignore": "node_modules/\ndist/\n", "test-gate.config.json": config(stopGate) });
    put(d, "dist/lib.mjs", "export const add = (a, b) => a + b;\n");
    start(d);
    put(d, "src.mjs", "2;\n");
    put(d, "dist/lib.mjs", "export const add = (a, b) => a - b;\n");
    const { before, end, says } = finish(d);
    assert.match(before.meaning, /proves nothing.*dist/);
    assert.match(says, /files that git ignores are missing: dist/);
    assert.doesNotMatch(end.systemMessage ?? "", PROOF);
  });
}

test("a copy with an editable install, without a submodule or with other packages proves nothing", () => {
  const d = project({ "a.test.mjs": suite("bad old"), "package.json": '{"type":"module"}', ".gitignore": "node_modules/\n.venv/\n" });
  const site = process.platform === "win32" ? ".venv/Lib/site-packages" : ".venv/lib/python3.12/site-packages";
  put(d, `${site}/own.pth`, path.join(d, "src") + "\n");
  const say = () => unit(d, "--before=HEAD").json.doubts?.join("; ") ?? "";
  assert.match(say(), /\.venv has the project installed in editable mode/);
  put(d, `${site}/own.pth`, path.join(d, ".venv", "share") + "\n");
  assert.equal(say(), "");
  put(d, "package.json", '{"type":"module","scripts":{"x":"y"}}');
  assert.equal(say(), "", "a script is no package");
  put(d, "package.json", '{"type":"module","dependencies":{"x":"2"}}');
  assert.match(say(), /package\.json changed since/);
  git(d, "checkout", "-q", "--", "package.json");
  git(d, "update-index", "--add", "--cacheinfo", `160000,${git(d, "rev-parse", "HEAD")},sub`);
  git(d, "commit", "-q", "-m", "sub");
  assert.match(say(), /submodules are missing/);
});

test("work that was not committed when the session started: nothing is blamed on it, and nothing on the agent", () => {
  const d = project({ "lib.mjs": "1;\n" });
  put(d, "a.test.mjs", suite("one", "bad mine"));
  start(d);
  put(d, "lib.mjs", "2;\n");
  unit(d);
  const { reason } = stop(d);
  assert.match(reason, /not committed when the session started, so it cannot be proved/);
  assert.doesNotMatch(reason, /none of these failed/);
});

/** A runner that prints what a tool would print. */
const print = (text, code = 1) => `console.log(${JSON.stringify(text)}); process.exitCode = ${code};\n`;
const jest = (file) => `FAIL ${file}\n  ● Test suite failed to run\n\n    Cannot find module 'x'\n\nTest Suites: 1 failed, 1 passed, 2 total\nTests:       1 passed, 1 total\nTime:        1 s\n`;
const spec = (...bad) => `✔ fine (1ms)\n${bad.map((b) => `✖ ${b} (1ms)\n`).join("")}ℹ tests 9\nℹ pass 1\nℹ fail `;
for (const [what, was, now] of [
  ["another suite that cannot load", print(jest("old.test.js")), print(jest("new.test.js"))],
  ["a failure without a name", print(spec("old") + "1\n"), print(spec("old") + "2\n")],
  ["failures that never had a name", print(spec("old") + "3\n"), print(spec("old") + "3\n")],
  ["another exit code", print(spec("old") + "1\n", 1), print(spec("old") + "1\n", 3)],
]) {
  test(`what is not named is not called old: ${what}`, () => {
    const d = project({ "test-gate.config.json": cmd("node print.mjs", { strict: true }), "print.mjs": was });
    assert.equal(unit(d).json.ok, false);
    start(d);
    put(d, "print.mjs", now);
    put(d, "x.txt", "1");
    unit(d);
    assert.equal(stop(d).decision, "block");
    assert.equal(stop(d, true).decision, "block");
  });
}

test("two tools in one command: the second can fail unseen", () => {
  for (const [command, one] of [["node print.mjs ; node --version", false], ["node print.mjs && node --version", false], ["node --version && node print.test.mjs", true], ['node print.mjs "a;b"', true]]) {
    const d = project({ "test-gate.config.json": cmd(command), "print.mjs": print(spec("old") + "1\n"), "print.test.mjs": print(spec("old") + "1\n") });
    unit(d);
    start(d);
    put(d, "x.txt", "1");
    unit(d);
    // `;` is no separator in cmd.exe; the rule is about the text of the command
    assert.equal(PROOF.test(stop(d)?.systemMessage ?? ""), one, command);
  }
});

test("nested tests of node:test are all named, so an old failure in a group is recognised", () => {
  const d = project({ "a.test.mjs": `import { describe, it } from "node:test";\nimport assert from "node:assert/strict";\ndescribe("group", () => { it("fine", () => {}); it("bad", () => assert.equal(1, 2)); });\n` });
  unit(d);
  start(d);
  put(d, "x.txt", "1");
  unit(d);
  assert.match(stop(d).systemMessage, PROOF);
});

test("strict: a test that came back switched off explains no missing test", () => {
  const d = project({ "test-gate.config.json": config({ strict: true }) });
  unit(d);
  start(d);
  put(d, "a.test.mjs", suite("one", "two"));
  unit(d);
  stop(d);
  assert.equal(stop(d, true), null);
  put(d, "a.test.mjs", suite("one", "two", "three").replace('test("three"', 'if (process.env.NEVER)\ntest("three"'));
  unit(d);
  assert.match(stop(d).reason, /dropped from 3 to 2/);
  assert.match(stop(d, true).reason, /dropped from 3 to 2/);
});

test("fewer tests than in the last pass on an earlier commit: the user is told, nobody is blocked", () => {
  const d = project({ "b.test.mjs": suite("four", "five") });
  unit(d);
  put(d, "notes.txt", "x");
  commit(d);
  start(d);
  put(d, "b.test.mjs", suite("four", "five").replace('test("five"', 'if (process.env.NEVER)\ntest("five"'));
  unit(d);
  const out = stop(d);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /passes with 4 tests\. The last pass before this session, on an earlier state of this branch, had 5/);
  assert.equal(stop(d), null, "once");
});
