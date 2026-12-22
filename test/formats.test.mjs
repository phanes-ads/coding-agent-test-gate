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
  assert.equal(r.format, null, "judged by the ✔ and ✖ markers, not by the node:test report");
  assert.ok(r.counts.fail > 0);
  const silent = analyze({ text: "Error: boom\n", code: 1, check: { cmd: "x", format: "lines" } });
  assert.ok(silent.evidence, "a failure without a failing line still carries evidence");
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

// ---- edge cases found by auditing the parsers (each one was a false pass or a false fail before) ----

const blk = (pass, fail, extra = "") =>
  `ℹ tests ${pass + fail}\nℹ suites 0\nℹ pass ${pass}\nℹ fail ${fail}\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n${extra}`;

test("ANSI colour codes never hide a failing line or a summary", () => {
  const r = analyze({ text: "\x1b[32mOK\x1b[0m a\n\x1b[31mFAIL\x1b[0m b\n", code: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.counts.fail, 1);
  const spec = analyze({ text: "\x1b[90mℹ tests 2\x1b[0m\nℹ pass 1\nℹ fail 1\n", code: 0 });
  assert.equal(spec.format, "node-test");
  assert.equal(spec.ok, false);
});

test("node:test: a run with zero tests is not a pass", () => {
  const r = analyze({ text: blk(0, 0), code: 0 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no tests ran/);
});

test("allowNoTests lets a tool with nothing to run pass", () => {
  assert.equal(analyze({ text: blk(0, 0), code: 0, check: { cmd: "x", allowNoTests: true } }).ok, true);
  assert.equal(analyze({ text: blk(0, 0), code: 0, options: { allowNoTests: true } }).ok, true);
});

test("node:test: two runs in one command (a; b) - a failure in the first is not forgotten", () => {
  const r = analyze({ text: blk(3, 2) + blk(5, 0), code: 0 });
  assert.equal(r.ok, false);
  assert.deepEqual(r.counts, { ok: 8, fail: 2 });
});

test("node:test: a cancelled test (for example a timeout) is a failure even with exit 0", () => {
  const r = analyze({ text: fx("node-test-cancelled.txt"), code: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.counts.fail, 1);
  assert.match(r.failures[0].line, /^✖ slow/);
});

test("node:test: a failing TODO test does not fail the run (real output)", () => {
  const r = analyze({ text: fx("node-test-todo.txt"), code: 0 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.counts, { ok: 1, fail: 0 });
  assert.equal(r.failures.length, 0);
});

test("TAP: a failing TODO test is not a failure, a SKIP is not a pass (real output)", () => {
  const r = analyze({ text: fx("tap-todo-skip.txt"), code: 0 });
  assert.equal(r.format, "tap");
  assert.equal(r.ok, true);
  assert.equal(r.failures.length, 0);
});

test("TAP: Bail out! is a failure", () => {
  const r = analyze({ text: "TAP version 13\nok 1 - a\nBail out! database is down\n", code: 0 });
  assert.equal(r.ok, false);
  assert.match(r.failures[0].line, /Bail out/);
});

test("TAP: fewer results than the plan announced means the run was cut short", () => {
  const r = analyze({ text: "TAP version 13\n1..3\nok 1 - a\nok 2 - b\n", code: 0 });
  assert.equal(r.ok, false);
  assert.match(r.failures[0].line, /plan 1\.\.3 but 2 result/);
});

test("TAP: a complete plan passes, and tape-style double spaces in the summary are read", () => {
  const r = analyze({ text: "TAP version 13\nok 1 a\nok 2 b\n1..2\n# tests 2\n# pass  2\n# fail  0\n", code: 0 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.counts, { ok: 2, fail: 0 });
});

test("TAP: a run with no results at all is not a pass", () => {
  const r = analyze({ text: "TAP version 13\n1..0\n", code: 0 });
  assert.equal(r.ok, false);
});

test("unittest: zero tests is not a pass", () => {
  const r = analyze({ text: "\n----------------------------------------------------------------------\nRan 0 tests in 0.000s\n\nNO TESTS RAN\n", code: 0 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no tests ran/);
});

test("an invalid regex in the config is a clear error that names the option", () => {
  assert.throws(() => analyze({ text: "x", code: 0, check: { cmd: "x", okLine: "(" } }), /okLine.*not a valid regular expression/);
  assert.throws(() => analyze({ text: "x", code: 0, check: { cmd: "x", expectSummary: "[" } }), /expectSummary/);
});

test("CRLF, Unicode and an empty output do not break the parsers", () => {
  const crlf = fx("node-test-pass.txt").replace(/\n/g, "\r\n");
  assert.deepEqual(analyze({ text: crlf, code: 0 }).counts, { ok: 2, fail: 0 });
  assert.equal(analyze({ text: "", code: 0 }).ok, true);
  assert.equal(analyze({ text: "✔ zażółć gęślą jaźń 🚀\nOK  ü\n", code: 0 }).counts.ok, 2);
});

test("property: random text never crashes the analyzer and exit 0 plus a FAIL line never passes", () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const bits = ["OK", "FAIL", "ℹ tests ", "ℹ fail ", "ℹ pass ", "ok 1 - x", "not ok 2 - y", "TAP version 13", "Ran 3 tests in 0.1s", "FAILED (failures=1)", "\x1b[31m", "\r", "\n", " ", "1..", "# fail ", "9", "0", "✖ ", "# TODO", "Bail out!"];
  for (let n = 0; n < 400; n++) {
    let text = "";
    for (let k = 0, len = Math.floor(rnd() * 40); k < len; k++) text += bits[Math.floor(rnd() * bits.length)];
    for (const code of [0, 1, null]) {
      const r = analyze({ text, code, signal: code === null ? "SIGKILL" : null });
      assert.equal(typeof r.ok, "boolean");
      assert.ok(Array.isArray(r.failures));
      if (code !== 0) assert.equal(r.ok, false);
    }
    const withFail = analyze({ text: text + "\nFAIL boom\n", code: 0, check: { cmd: "x", format: "lines" } });
    assert.equal(withFail.ok, false);
  }
});

// ---- pytest and Jest (real output, captured from pytest 9.2.0 and Jest 30.5.2) ----

test("pytest, passing run", () => {
  const r = analyze({ text: fx("pytest-pass.txt"), code: 0 });
  assert.equal(r.format, "pytest");
  assert.deepEqual(r.counts, { ok: 2, fail: 0 });
  assert.equal(r.ok, true);
});

test("pytest, failing run: a failure and a setup error, with their messages; skipped and xfailed are neither", () => {
  const r = analyze({ text: fx("pytest-fail.txt"), code: 1 });
  assert.equal(r.format, "pytest");
  assert.deepEqual(r.counts, { ok: 1, fail: 2 });
  assert.equal(r.failures.length, 2);
  assert.match(r.failures[0].line, /^FAILED test_a\.py::test_breaks/);
  assert.ok(r.failures[0].context.some((l) => l.includes("assert (2 + 2) == 5")), "the assertion is in the context");
  assert.match(r.failures[1].line, /^ERROR test_a\.py::test_errors/);
  assert.ok(r.failures[1].context.some((l) => l.includes("fixture 'nope' not found")));
});

test("pytest -q (no banner) is recognised too", () => {
  const r = analyze({ text: fx("pytest-q-fail.txt"), code: 1 });
  assert.equal(r.format, "pytest");
  assert.deepEqual(r.counts, { ok: 3, fail: 2 });
});

test("pytest: failures with exit code 0 never pass, and 'no tests ran' is not a pass", () => {
  assert.equal(analyze({ text: fx("pytest-fail.txt"), code: 0 }).ok, false);
  const none = analyze({ text: fx("pytest-none.txt"), code: 0 });
  assert.equal(none.ok, false);
  assert.match(none.reason, /no tests ran/);
});

test("Jest, passing run", () => {
  const r = analyze({ text: fx("jest-pass.txt"), code: 0 });
  assert.equal(r.format, "jest");
  assert.deepEqual(r.counts, { ok: 2, fail: 0 });
  assert.equal(r.ok, true);
});

test("Jest, failing run (real output with colour codes): the test, its file and the assertion", () => {
  const r = analyze({ text: fx("jest-fail.txt"), code: 1 });
  assert.equal(r.format, "jest");
  assert.deepEqual(r.counts, { ok: 1, fail: 1 });
  assert.equal(r.failures.length, 1);
  assert.equal(r.failures[0].line, "● breaks");
  assert.equal(r.failures[0].location, "./a.test.js");
  assert.ok(r.failures[0].context.some((l) => l.includes("Expected: 5")));
  assert.equal(analyze({ text: fx("jest-fail.txt"), code: 0 }).ok, false);
});

test("Jest: a suite that failed to run counts as a failure, console output is not a failure", () => {
  const r = analyze({ text: fx("jest-multi.txt"), code: 1 });
  assert.equal(r.format, "jest");
  assert.deepEqual(r.counts, { ok: 2, fail: 3 });
  const lines = r.failures.map((f) => f.line);
  assert.deepEqual(lines, ["● breaks", "● b1", "● Test suite failed to run"]);
  assert.equal(analyze({ text: fx("jest-multi.txt"), code: 0 }).ok, false);
});

test("Jest 'No tests found' is a plain failure through the exit code", () => {
  const r = analyze({ text: fx("jest-none.txt"), code: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "exit code 1");
});
