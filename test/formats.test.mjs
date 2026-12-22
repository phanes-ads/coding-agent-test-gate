import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyze } from "../src/analyze.mjs";

// Real output captured from node:test, its TAP reporter and Python unittest (paths anonymised).
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "formats");
const fx = (n) => fs.readFileSync(path.join(DIR, n), "utf8");

test("node:test, failing run: exact counts, the failing test, its message and location", () => {
  const r = analyze({ text: fx("node-test-fail.txt"), code: 1 });
  assert.equal(r.format, "node-test");
  assert.deepEqual(r.counts, { ok: 1, fail: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0].line, /^✖ breaks/);
  assert.equal(r.failures[0].location, "a.test.mjs:3:1");
  assert.ok(r.failures[0].context.some((l) => l.includes("2 !== 3")));
});

test("node:test, passing run", () => {
  const r = analyze({ text: fx("node-test-pass.txt"), code: 0 });
  assert.equal(r.format, "node-test");
  assert.deepEqual(r.counts, { ok: 2, fail: 0 });
  assert.equal(r.ok, true);
});

test("node:test: failing tests with exit code 0 never pass", () => {
  const r = analyze({ text: fx("node-test-fail.txt"), code: 0 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /1 failing test\(s\) with exit code 0/);
});

test("TAP, failing run", () => {
  const r = analyze({ text: fx("tap-fail.txt"), code: 1 });
  assert.equal(r.format, "tap");
  assert.deepEqual(r.counts, { ok: 1, fail: 1 });
  assert.equal(r.failures[0].line, "not ok 2 - breaks");
  assert.ok(r.failures[0].context.some((l) => l.includes("2 !== 3")));
});

test("TAP, passing run", () => {
  const r = analyze({ text: fx("tap-pass.txt"), code: 0 });
  assert.equal(r.format, "tap");
  assert.deepEqual(r.counts, { ok: 2, fail: 0 });
  assert.equal(r.ok, true);
});

test("unittest, failing run", () => {
  const r = analyze({ text: fx("unittest-fail.txt"), code: 1 });
  assert.equal(r.format, "unittest");
  assert.deepEqual(r.counts, { ok: 1, fail: 1 });
  assert.equal(r.failures[0].line, "FAIL: test_bad (t_u.T.test_bad)");
  assert.ok(r.failures[0].context.some((l) => l.includes("AssertionError: 2 != 3")));
});

test("unittest counts errors as failures and keeps both kinds", () => {
  const r = analyze({ text: fx("unittest-error.txt"), code: 1 });
  assert.deepEqual(r.counts, { ok: 1, fail: 2 });
  const heads = r.failures.map((f) => f.line.split(":")[0]).sort();
  assert.deepEqual(heads, ["ERROR", "FAIL"]);
  assert.ok(r.failures.find((f) => f.line.startsWith("ERROR")).context.some((l) => l.includes("ValueError: boom")));
});

test("unittest: skipped tests are not counted as passed", () => {
  const r = analyze({ text: fx("unittest-pass.txt"), code: 0 });
  assert.deepEqual(r.counts, { ok: 2, fail: 0 });
  assert.equal(r.ok, true);
});

test("format: lines switches the parsers off (line patterns only)", () => {
  const r = analyze({ text: fx("node-test-fail.txt"), code: 1, check: { cmd: "x", format: "lines" } });
  assert.equal(r.format, null);
  assert.equal(r.counts.fail, 0);
  assert.ok(r.evidence, "a failure without a failing line still carries evidence");
});

test("an explicit format that does not match the output falls back to the line patterns", () => {
  const r = analyze({ text: "OK  a\nFAIL b\n", code: 1, check: { cmd: "x", format: "tap" } });
  assert.equal(r.format, null);
  assert.deepEqual(r.counts, { ok: 1, fail: 1 });
});

test("an unknown format name is ignored, never a crash", () => {
  const r = analyze({ text: "OK  a\n", code: 0, check: { cmd: "x", format: "nope" } });
  assert.equal(r.ok, true);
  assert.equal(r.format, null);
});

test("output of an unknown tool still works through the exit code", () => {
  const r = analyze({ text: "some custom tool output\nall done\n", code: 3 });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 3);
  assert.equal(r.format, null);
});
