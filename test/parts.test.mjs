import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cleanup, runCli } from "./helpers.mjs";
import { commit, dirs, git, project, put, start, stop } from "./daily-helpers.mjs";
import { DEFAULTS, validateConfig } from "../src/config.mjs";
import { computeTreeHash, partOf } from "../src/hash.mjs";

// checks.<name>.files: a check that judges a part of the project
after(() => dirs.forEach(cleanup));
const cfg = (more = {}, stopGate = { checks: ["panel", "api"] }) =>
  JSON.stringify({ checks: { panel: { cmd: "node pass.mjs panel", files: ["panel/**"] }, api: { cmd: "node pass.mjs api", files: ["api/**"] }, all: { cmd: "node pass.mjs all" }, ...more }, stopGate });
const parts = (more, stopGate) => project({ "test-gate.config.json": cfg(more, stopGate), "panel/p.js": "1\n", "api/a.js": "1\n", "shared/s.js": "1\n" });
const asked = (out) => [...(out?.reason ?? "").matchAll(/(panel|api|all) \(/g)].map((m) => m[1]);
const run = (d, ...a) => runCli(d, a);

test("files: a change of one part asks only for the check of that part", () => {
  const d = parts();
  start(d);
  put(d, "panel/p.js", "2\n");
  assert.deepEqual(asked(stop(d)), ["panel"]);
  assert.equal(run(d, "panel").json.ok, true);
  assert.equal(stop(d), null);
});

test("files: a file that no check names counts for every check", () => {
  const d = parts();
  start(d);
  put(d, "shared/s.js", "2\n");
  assert.deepEqual(asked(stop(d)), ["panel", "api"]);
});

test("files: a pattern with a typo costs a run and leaves nothing unchecked", () => {
  const d = parts({ panel: { cmd: "node pass.mjs panel", files: ["pannel/**"] } });
  start(d);
  put(d, "panel/p.js", "2\n");
  assert.deepEqual(asked(stop(d)), ["panel", "api"]);
  assert.match(run(d, "doctor").stdout, /its part: pannel\/\*\* \(MATCHES NO FILE: look for a typo\)/);
});

test("files: a check that is not required cannot claim files away from the required ones", () => {
  const d = parts({ e2e: { cmd: "node pass.mjs", files: ["**"] } });
  start(d);
  put(d, "shared/s.js", "2\n");
  assert.deepEqual(asked(stop(d)), ["panel", "api"]);
});

test("files: a required check without files judges everything", () => {
  const d = parts({}, { checks: ["panel", "all"] });
  start(d);
  put(d, "api/a.js", "2\n");
  assert.deepEqual(asked(stop(d)), ["panel", "all"], "without the api check nobody else judges api/");
});

test("files: work in a part that was red or unverified before the session is asked for, the other part is not", () => {
  const d = parts({ api: { cmd: "node fail.mjs", files: ["api/**"] } });
  start(d);
  put(d, "panel/p.js", "2\n");
  run(d, "panel");
  assert.equal(stop(d), null);
  put(d, "api/a.js", "2\n");
  assert.deepEqual(asked(stop(d)), ["api"]);
});

test("files: a pass of one part survives a change of the other, not one of its own or of the config", () => {
  const d = parts();
  run(d, "panel");
  put(d, "api/a.js", "2\n");
  assert.equal(run(d, "panel").json.cached, true);
  assert.equal(run(d, "--status", "panel").json.valid, true);
  put(d, "panel/new.js", "1\n");
  assert.equal(run(d, "--status", "panel").json.valid, false);
  run(d, "panel");
  put(d, "test-gate.config.json", cfg({ api: { cmd: "node pass.mjs api", files: ["api/**", "shared/**"] } }));
  assert.equal(run(d, "--status", "panel").json.valid, false, "what the others name decides what is left for this check");
});

test("files: widening or narrowing them in the middle of a session is a rewritten check", () => {
  const d = parts();
  start(d);
  put(d, "test-gate.config.json", cfg({ api: { cmd: "node pass.mjs api", files: ["api/**", "panel/**"] } }));
  put(d, "panel/p.js", "2\n");
  run(d, "panel");
  run(d, "api");
  const out = stop(d);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /a required check was rewritten: panel[^]*files was/);
});

test("files: before a push the checks have to pass on the whole project", () => {
  const d = parts();
  run(d, "panel");
  run(d, "api");
  put(d, "panel/p.js", "2\n");
  run(d, "panel");
  commit(d);
  const push = () => runCli(d, ["hook", "pre-push"], `refs/heads/x ${git(d, "rev-parse", "HEAD")} refs/heads/x ${"0".repeat(40)}\n`);
  const r = push();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /api \(it passed before files outside its part[^]*Run: test-gate panel ; test-gate api --force/);
  assert.equal(run(d, "api", "--force").json.cached, false);
  assert.equal(push().status, 0, push().stderr);
});

test("files: an edit of another part while the check runs does not spoil its result, but is no proof for a push", () => {
  const d = parts({ panel: { cmd: "node w.mjs", files: ["panel/**", "w.mjs"] } });
  put(d, "w.mjs", `import fs from "node:fs"; fs.writeFileSync("api/a.js", "3\\n"); console.log("OK x");\n`);
  const r = run(d, "panel").json;
  assert.equal(r.ok, true);
  assert.equal(r.treeChanged, undefined);
  assert.equal("wholeTree" in r, false, "not a word for the agent");
  assert.match(runCli(d, ["hook", "pre-push", "--check=panel"], "").stderr, /outside its part of the project/);
});

test("files: outside of git as well", () => {
  const d = project({ "test-gate.config.json": cfg(), "panel/p.js": "1\n", "api/a.js": "1\n" }, { git: false });
  run(d, "panel");
  put(d, "api/a.js", "2\n");
  assert.equal(run(d, "--status", "panel").json.valid, true);
  put(d, "panel/p.js", "2\n");
  assert.equal(run(d, "--status", "panel").json.valid, false);
});

test("files: a submodule that a check names stays in its part, also when another check names everything", () => {
  const d = parts();
  fs.mkdirSync(path.join(d, "sub"));
  put(d, "sub/x.js", "1\n");
  const inner = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: path.join(d, "sub"), stdio: "ignore" });
  inner("init", "-q");
  inner("add", "-A");
  inner("commit", "-q", "-m", "x");
  const config = { ...DEFAULTS, checks: { one: { cmd: "x", files: ["sub/**"] }, two: { cmd: "y", files: ["**"] } } };
  const part = partOf(config, { name: "one", ...config.checks.one });
  const was = computeTreeHash(d, config, undefined, part);
  put(d, "sub/x.js", "2\n");
  assert.notEqual(computeTreeHash(d, config, undefined, part), was);
});

test("files: the shape is checked", () => {
  for (const files of ["panel/**", [], [1], [" "], ["!x"]]) assert.match(validateConfig({ checks: { a: { cmd: "x", files } } }).join(), /checks\.a\.files must be a non-empty array/);
  assert.deepEqual(validateConfig({ checks: { a: { cmd: "x", files: ["a/**"] } } }), []);
});

test("ci: every check runs in full, and a changed part is a rewritten check", () => {
  const d = parts();
  git(d, "branch", "base");
  put(d, "api/a.js", "2\n");
  commit(d);
  let r = runCli(d, ["ci", "--base=base"]).json;
  assert.equal(r.ok, true);
  assert.deepEqual(r.checks.map((c) => c.name), ["panel", "api"]);
  put(d, "test-gate.config.json", cfg({ panel: { cmd: "node pass.mjs panel", files: ["panel/x/**"] } }));
  commit(d);
  r = runCli(d, ["ci", "--base=base"]).json;
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /check panel was rewritten[^]*files was \["panel\/\*\*"\], now \["panel\/x\/\*\*"\]/);
});

// what an independent review found
const imports = { "test-gate.config.json": JSON.stringify({ checks: { panel: { cmd: "node p.mjs", files: ["panel/**", "p.mjs"] }, api: { cmd: "node pass.mjs", files: ["api/**"] } } }), "p.mjs": 'import fs from "node:fs"; const ok = fs.readFileSync("api/a.js", "utf8") !== "bad\\n"; console.log(ok ? "OK x" : "FAIL x"); process.exit(ok ? 0 : 1);', "panel/p.js": "1\n", "api/a.js": "1\n" };

test("files: a check that this session ran and that is red holds it, even when its own part did not change", () => {
  const d = project(imports);
  start(d);
  put(d, "api/a.js", "bad\n");
  assert.equal(run(d, "panel").json.ok, false);
  assert.equal(run(d, "api").json.ok, true);
  assert.deepEqual(asked(stop(d)), ["panel"]);
  put(d, "api/a.js", "good\n");
  const r = run(d, "panel").json;
  assert.equal(r.ok, true);
  assert.equal(r.unstable, undefined, "the code changed in between: that is not a flaky test");
  run(d, "api");
  assert.equal(stop(d), null);
});

test("files: a part that belongs to a check the gate does not ask for is not left unchecked", () => {
  for (const gate of [{ checks: ["panel", "api"] }, undefined]) {
    const d = project({ "test-gate.config.json": JSON.stringify({ checks: { panel: { cmd: "node pass.mjs", files: ["panel/**"] }, api: { cmd: "node pass.mjs x", files: ["api/**"] } }, ...(gate ? { stopGate: gate } : {}) }), "panel/p.js": "1\n", "api/a.js": "1\n" });
    const input = JSON.stringify({ session_id: "s", cwd: d });
    run(d, "panel");
    runCli(d, ["hook", "session-start", "--check=panel"], input);
    put(d, "api/a.js", "2\n");
    const gateSays = (...more) => JSON.parse(runCli(d, ["hook", "stop", "--check=panel", ...more], input).stdout || "null");
    const out = gateSays();
    assert.equal(out?.decision, "block");
    assert.match(out.reason, /panel --force/);
    assert.equal(gateSays("--run"), null, "the hook runs it again itself");
  }
});

test("files: a check that writes outside of its part is named before a push, not sent in circles", () => {
  const d = parts({ panel: { cmd: "node w.mjs", files: ["panel/**", "w.mjs"] } });
  put(d, "w.mjs", 'import fs from "node:fs"; fs.appendFileSync("api/a.js", "x"); console.log("OK x");\n');
  run(d, "panel", "--force");
  run(d, "panel", "--force");
  assert.match(runCli(d, ["hook", "pre-push", "--check=panel"], "").stderr, /api\/a\.js changed while the check was running, outside its part/);
});
