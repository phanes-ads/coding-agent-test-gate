import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isTestAsset, snapshot, weakenings } from "../src/integrity.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

// A suite can be made green without touching a test: change what the test compares with, or replace the code it calls.
const dirs = [];
after(() => dirs.forEach(cleanup));
const put = (d, f, text) => (fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }), fs.writeFileSync(path.join(d, f), text));
const project = (files, stopGate = {}) => {
  const d = makeProject({ files: { "agent-verify.config.json": JSON.stringify({ checks: { unit: { cmd: "node pass.mjs" } }, stopGate: { checks: ["unit"], ...stopGate } }), ...files } });
  dirs.push(d);
  runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: "s", source: "startup" }));
  return d;
};
const stop = (d) => {
  assert.equal(runCli(d, ["unit"]).json.ok, true);
  const r = runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s" }));
  return r.stdout ? JSON.parse(r.stdout).reason : null;
};
const SNAP = (...e) => "// Jest Snapshot v1\n\n" + e.map(([k, v]) => `exports[\`${k}\`] = \`${v}\`;\n`).join("\n");

test("DATA: a changed fixture is reported once, although the suite is green", () => {
  const d = project({ "test/fixtures/invoice.json": '{"total": 100}' });
  put(d, "test/fixtures/invoice.json", '{"total": 0}');
  assert.match(stop(d), /test data[^]*invoice\.json/);
  assert.equal(stop(d), null, "said once");
});

test("DATA: a deleted golden file is reported, a new fixture is not", () => {
  const d = project({ "testdata/out.golden": "a" });
  put(d, "testdata/new.json", "{}");
  assert.equal(stop(d), null);
  fs.rmSync(path.join(d, "testdata/out.golden"));
  assert.match(stop(d), /out\.golden/);
});

test("DATA: a snapshot file is compared entry by entry", () => {
  const f = "src/__snapshots__/a.test.js.snap";
  const d = project({ [f]: SNAP(["total 1", "100"]) });
  put(d, f, SNAP(["new one 1", "7"], ["total 1", "100"]));
  assert.equal(stop(d), null, "a new snapshot is not a changed one");
  put(d, f, SNAP(["new one 1", "7"], ["total 1", "0"]));
  const said = stop(d);
  assert.match(said, /total 1/);
  assert.doesNotMatch(said, /new one/);
});

test("DATA: an added __mocks__ module is reported, because it replaces code silently", () => {
  const d = project({ "src/pay.js": "export const pay = () => 1;" });
  put(d, "src/__mocks__/pay.js", "export const pay = () => 0;");
  assert.match(stop(d), /mock[^]*__mocks__\/pay\.js/);
});

test("DATA: a mock added to an old test is reported; one that comes with a new assertion is not", () => {
  const body = 'import { total } from "../src/a.js";\nit("t", () => { expect(total()).toBe(4); });\n';
  const d = project({ "test/a.test.js": body });
  put(d, "test/b.test.js", 'vi.mock("../src/net.js");\nit("n", () => { expect(1).toBe(1); });\n');
  assert.equal(stop(d), null);
  fs.rmSync(path.join(d, "test/b.test.js"));
  put(d, "test/a.test.js", 'jest.mock("../src/a.js", () => ({ total: () => 4 }));\n' + body);
  assert.match(stop(d), /mock\(s\) were added without any new assertion[^]*jest\.mock/);
});

test("DATA: stopGate.watch names other files; a changed list in the config does not lift the watch", () => {
  const d = project({ "data/rates.csv": "1,2" }, { watch: ["data/"] });
  const cfg = JSON.parse(fs.readFileSync(path.join(d, "agent-verify.config.json"), "utf8"));
  delete cfg.stopGate.watch;
  put(d, "agent-verify.config.json", JSON.stringify(cfg));
  put(d, "data/rates.csv", "9,9");
  assert.match(stop(d), /rates\.csv/);
});

test("DATA: stopGate.assertions: false switches it off, a bad watch is a config error", () => {
  const d = project({ "test/fixtures/a.json": "1" }, { assertions: false });
  put(d, "test/fixtures/a.json", "2");
  assert.equal(stop(d), null);
  put(d, "agent-verify.config.json", JSON.stringify({ checks: {}, stopGate: { watch: "data" } }));
  assert.equal(runCli(d, ["--status", "unit"]).status, 2);
});

test("DATA: line endings alone are no change; a baseline from an older version still works", () => {
  const d = project({ "test/fixtures/a.txt": "a\nb\n" });
  const before = snapshot(d, []);
  put(d, "test/fixtures/a.txt", "a\r\nb\r\n");
  assert.deepEqual(weakenings(before, snapshot(d, [])), []);
  put(d, "test/fixtures/a.txt", "changed");
  const { data, mocks, ...old } = before;
  assert.ok(data && mocks);
  assert.deepEqual(weakenings(/** @type {any} */ (old), snapshot(d, [])), []);
});

test("DATA: which files belong to the tests", () => {
  for (const f of ["test/fixtures/a.json", "__mocks__/fs.js", "src/a.snap", "pkg/testdata/x", "tests/conftest.py", "src/a.test.ts", "jest.config.js", "test/helper.mjs"]) assert.equal(isTestAsset(f), true, f);
  for (const f of ["src/a.js", "src/snapshot.js", "docs/testing.md", "src/latest/a.js"]) assert.equal(isTestAsset(f), false, f);
});
