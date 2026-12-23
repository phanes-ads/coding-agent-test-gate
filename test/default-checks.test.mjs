import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

const dirs = [];
after(() => dirs.forEach(cleanup));
const project = (config) => {
  const d = makeProject({ files: { "test-gate.config.json": JSON.stringify(config) } });
  dirs.push(d);
  return d;
};
const checks = { unit: { cmd: "node pass.mjs" }, lint: { cmd: "node pass.mjs" } };
const input = JSON.stringify({ session_id: "s", source: "startup" });

// found in a live session: `init` and `hook install claude` without --check gave a gate that required nothing
test("a gate installed without --check requires every check of the config, as `ci` does", () => {
  const d = project({ checks });
  runCli(d, ["hook", "session-start"], input);
  assert.equal(runCli(d, ["hook", "stop"], input).stdout, "", "nothing changed yet");
  fs.writeFileSync(path.join(d, "a.txt"), "x");
  const { reason } = JSON.parse(runCli(d, ["hook", "stop"], input).stdout);
  assert.match(reason, /unit/);
  assert.match(reason, /lint/);
  const push = runCli(d, ["hook", "pre-push"]);
  assert.equal(push.status, 1);
  assert.match(push.stderr, /unit[^]*lint/);
});

test("an empty stopGate.checks still means: require nothing", () => {
  const d = project({ checks, stopGate: { checks: [] } });
  runCli(d, ["hook", "session-start"], input);
  fs.writeFileSync(path.join(d, "a.txt"), "x");
  assert.equal(runCli(d, ["hook", "stop"], input).stdout, "");
  assert.equal(runCli(d, ["hook", "pre-push"]).status, 0);
});
