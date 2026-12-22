import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyze } from "../src/analyze.mjs";

// Real output: Go 1.27, Cargo 1.100, Vitest 5.1, Mocha, pytest 7 and 8 (xdist, cov, --tb=short -rA), Jest 27 and 29.
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "formats");
const fx = (n) => fs.readFileSync(path.join(DIR, `${n}.txt`), "utf8");
const run = (n, code = 0) => analyze({ text: fx(n), code });

/** fixture, format, ok, fail, first lines of the failures; judged with exit code 0, so the parser alone must decide */
const TABLE = [
  ["go-pass", "go", 1, 0, []],
  ["go-v-pass", "go", 2, 0, []],
  ["go-fail", "go", 1, 3, ["FAIL\texample.com/proj/broken [build failed]", "--- FAIL: TestBreaks", "--- FAIL: TestTable/bad"]],
  ["go-v-fail", "go", 4, 2, ["--- FAIL: TestBreaks", "--- FAIL: TestTable/bad"]],
  ["go-panic", "go", 0, 1, ["--- FAIL: TestPanics"]],
  ["cargo-pass", "cargo", 3, 0, []],
  ["cargo-fail", "cargo", 1, 1, ["test tests::breaks ... FAILED"]],
  ["cargo-nff", "cargo", 3, 1, ["test tests::breaks ... FAILED"]],
  ["vitest-pass", "vitest", 2, 0, []],
  ["vitest-fail", "vitest", 3, 2, ["FAIL  broken.test.js", "FAIL  a.test.js > group > breaks"]],
  ["mocha-pass", "mocha", 2, 0, []],
  ["mocha-fail", "mocha", 1, 1, ["1) math"]],
  ["jest27", "jest", 4, 3, ["● breaks", "● b1", "● Test suite failed to run"]],
  ["jest29", "jest", 4, 3, ["● breaks", "● b1", "● Test suite failed to run"]],
  ["py7-fail", "pytest", 1, 2, ["FAILED test_a.py::test_breaks", "ERROR test_a.py::test_errors"]],
  ["py8-xdist", "pytest", 3, 2, ["FAILED test_a.py::test_breaks", "ERROR test_a.py::test_errors"]],
  ["py8-short", "pytest", 1, 2, ["ERROR test_a.py::test_errors", "FAILED test_a.py::test_breaks"]],
  ["py8-cov", "pytest", 2, 0, []],
];
for (const [name, format, ok, fail, first] of TABLE) {
  test(`real output ${name}: ${ok} passed, ${fail} failed`, () => {
    const r = run(name);
    assert.equal(r.format, format);
    assert.deepEqual(r.counts, { ok, fail });
    assert.equal(r.ok, fail === 0);
    assert.equal(r.failures.length, first.length);
    first.forEach((f, i) => assert.ok(r.failures.some((x) => x.line.startsWith(f)), `${f} in ${JSON.stringify(r.failures.map((x) => x.line))}`));
    for (const f of r.failures) assert.ok(f.context.length > 0, `context of ${f.line}`);
  });
}

test("the failure context carries the message", () => {
  const has = (n, s) => assert.ok(run(n).failures.some((f) => f.context.join("\n").includes(s)), `${n}: ${s}`);
  has("go-fail", "undefined: undefinedThing");
  has("go-fail", "Add(2, 2) = 4, want 5");
  has("go-v-fail", "Add(2, 2) = 4, want 5");
  has("go-v-fail", "sub broke");
  has("go-panic", "assignment to entry in nil map");
  has("cargo-fail", "right: 5");
  has("vitest-fail", "expected 4 to be 5");
  has("vitest-fail", "Cannot find module");
  has("mocha-fail", "4 == 5");
});

for (const n of ["go-none", "go-norun", "cargo-none", "vitest-none", "mocha-none", "jest29-none"]) {
  test(`${n}: a tool that exits 0 after running nothing is not a pass`, () => {
    const r = run(n);
    assert.equal(r.ok, false);
    assert.match(r.reason, /no tests ran/);
  });
}

test("cargo: a compile error is a plain failure with evidence", () => {
  const r = run("cargo-broken", 101);
  assert.equal(r.ok, false);
  assert.ok(r.evidence.some((l) => l.includes("could not compile")));
});

test("cargo: a test binary that died before its result line is a failure", () => {
  const cut = fx("cargo-pass").replace(/test result: ok\. 1 passed; 0 failed; 1 ignored.*\n/, "");
  assert.equal(analyze({ text: cut, code: 0 }).ok, false);
});

test("several reports in one command: a failure in ANY of them counts, for every parser", () => {
  const pairs = [["pytest-fail", "pytest-pass"], ["jest-fail", "jest-pass"], ["unittest-fail", "unittest-pass"], ["tap-fail", "tap-pass"], ["vitest-fail", "vitest-pass"], ["mocha-fail", "mocha-pass"], ["go-fail", "go-pass"], ["cargo-fail", "cargo-pass"], ["node-test-fail", "node-test-pass"]];
  for (const [bad, good] of pairs) {
    const sum = run(bad).counts.ok + run(good).counts.ok;
    for (const text of [fx(bad) + "\n" + fx(good), fx(good) + "\n" + fx(bad)]) {
      const r = analyze({ text, code: 0 });
      assert.equal(r.ok, false, `${bad} + ${good}`);
      assert.equal(r.counts.ok, sum, `${bad} + ${good} counts`);
    }
  }
});

test("two different tools in one command are both judged", () => {
  const r = analyze({ text: fx("node-test-pass") + "\n" + fx("pytest-fail"), code: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.format, "node-test+pytest");
  assert.deepEqual(r.counts, { ok: 3, fail: 2 });
});

test("default line patterns: indented and symbol markers count, a zero summary does not", () => {
  assert.equal(analyze({ text: "  FAIL b\n", code: 0 }).ok, false);
  assert.equal(analyze({ text: "✗ login\n", code: 0 }).ok, false);
  assert.equal(analyze({ text: "❌ login\n", code: 0 }).ok, false);
  assert.equal(analyze({ text: "✓ a\n  ✔ b\nPASSED c\nOK: d\n", code: 0 }).counts.ok, 4);
  assert.equal(analyze({ text: "PASSED: 12\nFAILED: 0\n", code: 0 }).ok, true);
  assert.equal(analyze({ text: "FAILED: 10\n", code: 0 }).ok, false);
});

test("a FAIL line printed by the code under test does not fail a run the test tool reports as green", () => {
  const r = analyze({ text: "FAIL is just a log line of the app\n" + fx("jest-pass"), code: 0 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.failures, []);
});

test("a check that declares a format fails when that tool's report is missing", () => {
  const r = analyze({ text: "nothing here\n", code: 0, check: { cmd: "x", format: "pytest" } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no pytest report/);
});

test("pytest summaries with two-word counters are recognised", () => {
  const r = analyze({ text: "==== 1 passed, 2 subtests passed in 0.01s ====\n", code: 0 });
  assert.equal(r.format, "pytest");
  assert.equal(r.ok, true);
});

test("node-test: a test file that does not load brings its real error along, not only 'test failed' (captured from a live run)", () => {
  const r = run("node-test-load-error", 1);
  assert.equal(r.failures.length, 1);
  assert.match((r.evidence ?? []).join("\n"), /does not provide an export named 'add'/);
  assert.equal(run("node-test-fail", 1).evidence, undefined, "a failure that explains itself needs nothing more");
});
