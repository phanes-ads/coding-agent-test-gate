import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.mjs";

test("a clean run with exit 0 passes", () => {
  const r = analyze({ text: "OK  a\nOK  b\n", code: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.reason, null);
  assert.deepEqual(r.counts, { ok: 2, fail: 0 });
  assert.equal(r.failures.length, 0);
  assert.equal(r.evidence, undefined);
});

test("PASS lines count as passing too", () => {
  const r = analyze({ text: "PASS x\nPASS y\nPASS z\n", code: 0 });
  assert.equal(r.counts.ok, 3);
});

test("every failing line is reported with its context", () => {
  const text = ["OK  a", "FAIL b", "  expected 1", "  received 2", "OK  c", "FAIL d", "  nope"].join("\n");
  const r = analyze({ text, code: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "exit code 1");
  assert.equal(r.counts.fail, 2);
  assert.equal(r.failures[0].line, "FAIL b");
  assert.deepEqual(r.failures[0].context.slice(0, 2), ["  expected 1", "  received 2"]);
  assert.equal(r.failures[1].line, "FAIL d");
});

test("context is capped at contextLines lines but never drops a failing line", () => {
  const text = ["FAIL x", ...Array.from({ length: 100 }, (_, i) => `line ${i}`)].join("\n");
  const r = analyze({ text, code: 1, options: { contextLines: 5 } });
  assert.equal(r.failures.length, 1);
  assert.equal(r.failures[0].context.length, 5);
});

test("a failing line with exit code 0 is still a failure", () => {
  const r = analyze({ text: "OK  a\nFAIL b\n", code: 0 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /1 failing line\(s\) with exit code 0/);
});

test("a missing required summary line is a failure even with exit 0", () => {
  const r = analyze({ text: "OK  a\n", code: 0, check: { cmd: "x", expectSummary: "^ALL TESTS OK$" } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /missing summary line/);
});

test("the required summary line makes a run pass and is reported", () => {
  const r = analyze({ text: "OK  a\nALL TESTS OK\n", code: 0, check: { cmd: "x", expectSummary: "^ALL TESTS OK$" } });
  assert.equal(r.ok, true);
  assert.equal(r.summary, "ALL TESTS OK");
});

test("a timeout is a failure with exit code 124", () => {
  const r = analyze({ text: "OK  a\nALL TESTS OK\n", code: null, timedOut: true, timeoutMs: 500 });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 124);
  assert.equal(r.reason, "timeout after 500 ms");
});

test("a kill signal is a failure with exit code 128", () => {
  const r = analyze({ text: "", code: null, signal: "SIGKILL" });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 129);
  assert.match(r.reason, /SIGKILL/);
});

test("a crash without failing lines carries error evidence and the tail", () => {
  const text = ["starting", "TypeError: boom", "    at file.js:1", "done"].join("\n");
  const r = analyze({ text, code: 1, options: { tailLines: 2 } });
  assert.equal(r.ok, false);
  assert.ok(r.evidence.some((l) => l.includes("TypeError: boom")));
  assert.ok(r.evidence.includes("--- tail ---"));
  assert.deepEqual(r.evidence.slice(-2), ["    at file.js:1", "done"]);
});

test("per-check patterns override the defaults", () => {
  const text = "ok - one\nnot ok - two\n";
  const r = analyze({ text, code: 1, check: { cmd: "x", okLine: "^ok ", failLine: "^not ok" } });
  assert.deepEqual(r.counts, { ok: 1, fail: 1 });
  assert.equal(r.failures[0].line, "not ok - two");
});

test("Windows line endings are handled", () => {
  const r = analyze({ text: "OK  a\r\nFAIL b\r\n  detail\r\n", code: 1 });
  assert.equal(r.failures[0].line, "FAIL b");
  assert.equal(r.failures[0].context[0], "  detail");
});
