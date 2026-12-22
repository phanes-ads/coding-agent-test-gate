import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "../src/cli.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

const dirs = [];
const project = (opts) => {
  const d = makeProject(opts);
  dirs.push(d);
  return d;
};
after(() => dirs.forEach(cleanup));

const PASS = "node pass.mjs";

test("a passing command: one JSON line, ok, exit 0, log written", () => {
  const d = project();
  const r = runCli(d, [PASS]);
  assert.equal(r.status, 0);
  assert.equal(r.lines.length, 1, "stdout must be exactly one line");
  assert.equal(r.json.ok, true);
  assert.equal(r.json.cached, false);
  assert.deepEqual(r.json.counts, { ok: 2, fail: 0 });
  assert.ok(fs.existsSync(path.join(d, r.json.logPath)), "log file exists");
  assert.match(fs.readFileSync(path.join(d, r.json.logPath), "utf8"), /ALL TESTS OK/);
});

test("the same tree returns the cached verdict", () => {
  const d = project();
  const first = runCli(d, [PASS]);
  const second = runCli(d, [PASS]);
  assert.equal(second.json.cached, true);
  assert.equal(second.json.treeHash, first.json.treeHash);
  assert.equal(second.status, 0);
});

test("the cache works even when the logs folder is not git-ignored", () => {
  const d = project(); // no .gitignore in this project
  runCli(d, [PASS]);
  assert.equal(runCli(d, [PASS]).json.cached, true);
});

test("editing a file invalidates the cache", () => {
  const d = project();
  runCli(d, [PASS]);
  fs.appendFileSync(path.join(d, "pass.mjs"), "// edit\n");
  assert.equal(runCli(d, [PASS]).json.cached, false);
});

test("--force reruns even on the same tree", () => {
  const d = project();
  runCli(d, [PASS]);
  assert.equal(runCli(d, [PASS, "--force"]).json.cached, false);
});

test("a failing command: ok false, the failure and its context are in the JSON, exit code is not 0", () => {
  const d = project();
  const r = runCli(d, ["node fail.mjs"]);
  assert.notEqual(r.status, 0);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.exitCode, 1);
  assert.equal(r.json.failures[0].line, "FAIL second");
  assert.deepEqual(r.json.failures[0].context.slice(0, 2), ["  expected 1", "  received 2"]);
});

test("a failed verdict is NOT served from the cache: a flaky test gets a fresh run on the same tree", () => {
  const flaky = `import fs from "node:fs"; const f = ".agent-logs/flaky-count"; if (fs.existsSync(f)) { console.log("OK  second try"); } else { fs.writeFileSync(f, "1"); console.log("FAIL first try"); process.exit(1); }\n`;
  const d = project({ files: { "flaky.mjs": flaky } });
  fs.mkdirSync(path.join(d, ".agent-logs"), { recursive: true });
  const first = runCli(d, ["node flaky.mjs"]);
  assert.equal(first.json.ok, false);
  assert.notEqual(first.status, 0);
  const again = runCli(d, ["node flaky.mjs"]);
  assert.equal(again.json.cached, false, "rerun, not replayed");
  assert.equal(again.json.ok, true);
  assert.equal(again.status, 0);
  assert.equal(runCli(d, ["node flaky.mjs"]).json.cached, true, "the PASS is cached");
});

test("a FAIL line with exit code 0 never passes", () => {
  const d = project();
  const r = runCli(d, ["node failzero.mjs"]);
  assert.equal(r.json.ok, false);
  assert.notEqual(r.status, 0);
});

test("a crash reports error evidence and a tail", () => {
  const d = project();
  const r = runCli(d, ["node crash.mjs"]);
  assert.equal(r.json.ok, false);
  assert.ok(r.json.evidence.some((l) => l.includes("TypeError: boom")));
});

test("a timeout kills the run and fails with exit code 124", () => {
  const d = project();
  const t0 = Date.now();
  const r = runCli(d, ["node hang.mjs", "--timeout=800"]);
  assert.equal(r.status, 124);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.exitCode, 124);
  assert.match(r.json.reason, /timeout after 800 ms/);
  assert.ok(Date.now() - t0 < 20_000, "the runner must not hang");
});

test("after a timeout the process ends promptly (no leftover fallback timer keeps it alive)", () => {
  const d = project();
  const t0 = Date.now();
  runCli(d, ["node hang.mjs", "--timeout=500"]);
  // 500 ms limit + process start + git hashing; the old 3 s fallback timer pushed this above 3.5 s
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
});

test("a timed-out run is never reused from the cache", () => {
  const d = project();
  runCli(d, ["node hang.mjs", "--timeout=500"]);
  assert.equal(runCli(d, ["node hang.mjs", "--timeout=500"]).json.cached, false);
});

test("a named check from the config, with a required summary line", () => {
  const config = JSON.stringify({ checks: { smoke: { cmd: "node pass.mjs", expectSummary: "^ALL TESTS OK$" } } });
  const d = project({ files: { "agent-verify.config.json": config } });
  const r = runCli(d, ["smoke"]);
  assert.equal(r.status, 0);
  assert.equal(r.json.name, "smoke");
  assert.equal(r.json.summary, "ALL TESTS OK");
});

test("a named check whose script never prints the summary fails even with exit 0", () => {
  const config = JSON.stringify({ checks: { smoke: { cmd: "node nosummary.mjs", expectSummary: "^ALL TESTS OK$" } } });
  const d = project({ files: { "agent-verify.config.json": config } });
  const r = runCli(d, ["smoke"]);
  assert.equal(r.json.ok, false);
  assert.match(r.json.reason, /missing summary line/);
  assert.notEqual(r.status, 0);
});

test("a real node:test run is parsed: format, counts and the failing test", () => {
  const files = { "a.test.mjs": `import { test } from "node:test"; import assert from "node:assert/strict";\ntest("adds", () => assert.equal(2, 2));\ntest("breaks", () => assert.equal(2, 3));\n` };
  const d = project({ files });
  const r = runCli(d, ["node --test a.test.mjs"]);
  assert.notEqual(r.status, 0);
  assert.ok(["node-test", "tap"].includes(r.json.format), "Node 18 and 20 print TAP when the output is not a terminal");
  assert.deepEqual(r.json.counts, { ok: 1, fail: 1 });
  assert.match(r.json.failures[0].line, /^(✖|not ok \d+ -) breaks/);
});

test("the report carries its own size next to the raw log size", () => {
  const d = project();
  const r = runCli(d, [PASS]);
  assert.ok(r.json.reportBytes > 0);
  assert.ok(Math.abs(r.json.reportBytes - Buffer.byteLength(r.lines[0])) < 20, "reportBytes is the size of the printed line");
  assert.equal(typeof r.json.logBytes, "number");
});

test("--status: invalid before a run, valid after a pass, invalid after an edit", () => {
  const d = project();
  const none = runCli(d, ["--status", PASS]);
  assert.equal(none.status, 1);
  assert.equal(none.json.valid, false);
  assert.equal(none.json.reason, "no cached result");

  runCli(d, [PASS]);
  const ok = runCli(d, ["--status", PASS]);
  assert.equal(ok.status, 0);
  assert.equal(ok.json.valid, true);

  fs.appendFileSync(path.join(d, "pass.mjs"), "// edit\n");
  const changed = runCli(d, ["--status", PASS]);
  assert.equal(changed.status, 1);
  assert.equal(changed.json.reason, "tree changed since the run");
});

test("--status never reports a failed run as valid", () => {
  const d = project();
  runCli(d, ["node fail.mjs"]);
  const s = runCli(d, ["--status", "node fail.mjs"]);
  assert.equal(s.status, 1);
  assert.equal(s.json.valid, false);
  assert.match(s.json.reason, /last run failed/);
});

test("--mark-stale invalidates every cached result", () => {
  const d = project();
  runCli(d, [PASS]);
  const mark = runCli(d, ["--mark-stale"]);
  assert.equal(mark.status, 0);
  assert.ok(mark.json.staleSince);
  assert.equal(runCli(d, ["--status", PASS]).json.valid, false);
  assert.equal(runCli(d, [PASS]).json.cached, false);
  // a run after the mark is valid again
  assert.equal(runCli(d, ["--status", PASS]).json.valid, true);
});

test("outside a git repository the cache works on the file tree", () => {
  const d = project({ git: false });
  runCli(d, [PASS]);
  assert.equal(runCli(d, [PASS]).json.cached, true);
  fs.appendFileSync(path.join(d, "pass.mjs"), "// edit\n");
  assert.equal(runCli(d, [PASS]).json.cached, false);
});

test("--cwd runs the check in another directory", () => {
  const d = project();
  const other = project({ git: false });
  const r = runCli(other, [PASS, `--cwd=${d}`]);
  assert.equal(r.status, 0);
  assert.ok(fs.existsSync(path.join(d, ".agent-logs")));
});

test("an invalid config is a clear error with exit code 2", () => {
  const d = project({ files: { "agent-verify.config.json": "{ nope" } });
  const r = runCli(d, [PASS]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not valid JSON/);
});

test("a named check without cmd is a clear error", () => {
  const d = project({ files: { "agent-verify.config.json": JSON.stringify({ checks: { broken: {} } }) } });
  const r = runCli(d, ["broken"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no "cmd"/);
});

test("usage errors exit with code 2", () => {
  const d = project();
  assert.equal(runCli(d, []).status, 2);
  assert.equal(runCli(d, ["--nope"]).status, 2);
  assert.equal(runCli(d, ["--timeout=abc", PASS]).status, 2);
  assert.equal(runCli(d, ["--status"]).status, 2);
});

test("--help and --version print and exit 0", () => {
  const d = project();
  const help = runCli(d, ["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /agent-verify/);
  const v = runCli(d, ["--version"]);
  assert.equal(v.status, 0);
  assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test("parseArgs: flags, the -- separator and --status", () => {
  assert.deepEqual(parseArgs(["unit", "--force", "--timeout=5"]).positional, ["unit"]);
  assert.equal(parseArgs(["unit", "--force"]).force, true);
  assert.equal(parseArgs(["unit", "--timeout=5"]).timeoutMs, 5);
  assert.deepEqual(parseArgs(["--", "--weird-cmd", "x"]).positional, ["--weird-cmd", "x"]);
  assert.deepEqual(parseArgs(["--status", "unit"]).statusTarget, ["unit"]);
  assert.ok(parseArgs(["--bogus"]).error);
});
