import { test, after } from "node:test";
import assert from "node:assert/strict";
import { commit, config, dirs, project, put, start, stop, suite, unit } from "./daily-helpers.mjs";
import { cleanup } from "./helpers.mjs";

// Findings of a review: tests that went missing.
after(() => dirs.forEach(cleanup));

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
