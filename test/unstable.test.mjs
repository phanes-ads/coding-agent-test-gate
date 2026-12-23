import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

// Seen on Express: a run failed on a busy port, the agent ran the suite again until it was green, and nobody heard of it.
const dirs = [];
after(() => dirs.forEach(cleanup));

/** A suite that fails as many times as the file outside the project says. */
function flaky(times, gate = {}) {
  const outside = makeProject({ files: { left: String(times) } });
  const left = JSON.stringify(path.join(outside, "left"));
  const d = makeProject({
    files: {
      "s.mjs": `import fs from "node:fs";\nconst n = Number(fs.readFileSync(${left}, "utf8"));\nfs.writeFileSync(${left}, String(n - 1));\nif (n > 0) { console.log("FAIL port is taken"); process.exit(1); }\nconsole.log("OK a");\n`,
      "agent-verify.config.json": JSON.stringify({ checks: { unit: { cmd: "node s.mjs" } }, stopGate: { checks: ["unit"], ...gate } }),
    },
  });
  dirs.push(outside, d);
  runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: "s", source: "startup" }));
  fs.writeFileSync(path.join(d, "new.txt"), "x");
  return { d, stop: (extra = {}) => { const r = runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s", ...extra })); return r.stdout ? JSON.parse(r.stdout) : null; } };
}

test("UNSTABLE: red twice, then green on the same code: allowed, and the user is told once", () => {
  const { d, stop } = flaky(2);
  assert.equal(runCli(d, ["unit"]).json.ok, false);
  assert.equal(runCli(d, ["unit"]).json.failedRuns, 2);
  const r = runCli(d, ["unit"]).json;
  assert.equal(r.ok, true);
  assert.equal(r.unstable.failedRuns, 2);
  assert.match(r.unstable.failures[0], /port is taken/);
  const out = stop();
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /unit failed 2 time\(s\) and then passed on exactly the same code.*port is taken/s);
  assert.equal(stop(), null, "told once");
});

test("UNSTABLE: a fix between the runs is a fix, not luck", () => {
  const { d, stop } = flaky(1);
  assert.equal(runCli(d, ["unit"]).json.ok, false);
  fs.writeFileSync(path.join(d, "new.txt"), "fixed");
  assert.equal(runCli(d, ["unit"]).json.unstable, undefined);
  assert.equal(stop(), null);
});

test("UNSTABLE: a failure in the agent's own shell and a pass in the hook are not compared", () => {
  const { d, stop } = flaky(1, { run: true });
  assert.equal(runCli(d, ["unit"]).json.ok, false);
  assert.equal(stop(), null);
});

test("UNSTABLE: --force after a doubtful pass keeps the doubt", () => {
  const { d } = flaky(1);
  runCli(d, ["unit"]);
  runCli(d, ["unit"]);
  assert.equal(runCli(d, ["unit", "--force"]).json.unstable.failedRuns, 1);
});
