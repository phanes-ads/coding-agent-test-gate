import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { analyze } from "../src/analyze.mjs";
import { fitReport } from "../src/report.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

// Captured from real projects with many failing tests: Click (pytest, 27 failures) and Express (mocha, 173 failures).
const dirs = [];
after(() => dirs.forEach(cleanup));
const fx = (n) => analyze({ text: fs.readFileSync(new URL(`./fixtures/formats/${n}.txt`, import.meta.url), "utf8"), code: 1 });
const size = (o) => Buffer.byteLength(JSON.stringify(o));

test("REPORT: 173 failing tests fit into the limit, the count stays exact, the first ones keep their error", () => {
  const r = fx("mocha-express-173");
  assert.equal(r.failures.length, 173);
  const s = fitReport(r, 12000);
  assert.ok(size(s) <= 12000, String(size(s)));
  assert.equal(s.counts.fail, 173);
  assert.match(s.failures[0].context.join("\n"), /expected 204 "No Content", got 500/);
  assert.equal(s.shortened.failures, 173);
  assert.equal(s.failures.length + s.shortened.notListed, 173);
  assert.equal(r.failures.length, 173, "the original is not touched");
});

test("REPORT: 27 failing pytest tests: every one is named, with its error line", () => {
  const s = fitReport(fx("pytest-click-27"), 12000);
  assert.ok(size(s) <= 12000);
  assert.equal(s.failures.length, 27);
  for (const f of s.failures) assert.match(f.line, /^FAILED tests/);
  assert.match(s.failures[0].context.join("\n"), /E {7}AssertionError/);
});

test("REPORT: a small report is left alone; 0 means no limit", () => {
  const r = fx("node-test-fail");
  assert.deepEqual(fitReport(r, 12000), r);
  const big = fx("mocha-express-173");
  assert.deepEqual(fitReport(big, 0), big);
});

test("REPORT: one enormous error message or a long tail cannot break the limit either", () => {
  const one = { ok: false, reason: "x", counts: { ok: 0, fail: 1 }, failures: [{ line: "FAIL " + "a".repeat(50000), context: ["b".repeat(90000)] }] };
  assert.ok(size(fitReport(one, 5000)) <= 5000);
  const crash = { ok: false, reason: "exit code 1", counts: { ok: 0, fail: 0 }, failures: [], evidence: Array.from({ length: 5000 }, (_, i) => `line ${i} ąż`) };
  const s = fitReport(crash, 5000);
  assert.ok(size(s) <= 5000);
  assert.equal(s.evidence.at(-1), "line 4999 ąż", "the end of the output matters most");
});

test("REPORT: the limit holds for every number and size of failures", () => {
  for (const n of [1, 3, 10, 40, 100, 300]) for (const width of [5, 80, 400]) for (const depth of [0, 2, 30]) for (const limit of [2000, 5000, 12000]) {
    const failures = Array.from({ length: n }, (_, i) => ({ line: `FAIL case ${i} ${"n".repeat(width)}`, context: Array.from({ length: depth }, (_, k) => `${k} expected ${"x".repeat(width)}`) }));
    const s = fitReport({ ok: false, reason: "exit code 1", counts: { ok: 0, fail: n }, failures, evidence: ["Error: " + "y".repeat(width)] }, limit);
    assert.ok(size(s) <= limit, `${n} failures, width ${width}, depth ${depth}: ${size(s)} > ${limit}`);
    assert.ok(s.failures.length >= 1);
  }
});

test("REPORT: the CLI prints the short one, reportLimitBytes changes it", () => {
  const suite = 'for (let i = 0; i < 100; i++) console.log("FAIL case " + i + "\\n   expected " + i + " got " + (i + 1) + " ".repeat(100) + ".");\nprocess.exitCode = 1;\n';
  const d = makeProject({ files: { "s.mjs": suite, "agent-verify.config.json": JSON.stringify({ checks: { unit: { cmd: "node s.mjs" } } }) } });
  dirs.push(d);
  const r = runCli(d, ["unit"]);
  assert.ok(r.stdout.length < 12200, String(r.stdout.length));
  assert.equal(r.json.counts.fail, 100);
  fs.writeFileSync(d + "/agent-verify.config.json", JSON.stringify({ reportLimitBytes: 0, checks: { unit: { cmd: "node s.mjs" } } }));
  assert.equal(runCli(d, ["unit"]).json.failures.length, 100);
});

test("pytest: a parametrised test shows its error, not thirty lines of decorators", () => {
  const r = fx("pytest-click-27");
  for (const f of r.failures) assert.ok(f.context.some((l) => /^E {3}/.test(l)), f.line);
});

test("mocha: the failure is named by its whole title", () => {
  const r = fx("mocha-express-173");
  assert.equal(r.failures[0].line, "1) app > .VERB() > should only call an error handling routing callback when an error is propagated");
  assert.match(r.failures[0].context[0], /expected 204/);
});
