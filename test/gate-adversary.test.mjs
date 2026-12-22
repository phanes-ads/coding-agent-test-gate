import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runStopHook, runSessionStartHook } from "../src/hook.mjs";
import { loadConfig, findProjectRoot } from "../src/config.mjs";
import { computeTreeHash } from "../src/hash.mjs";
import { checkStatus } from "../src/run.mjs";
import { BIN, makeProject, cleanup, runCli } from "./helpers.mjs";

// Attempts to get past the Stop gate that were found by attacking it, and what the gate does now.

const dirs = [];
const project = (opts) => {
  const d = makeProject(opts);
  dirs.push(d);
  return d;
};
after(() => dirs.forEach(cleanup));

const gateConfig = JSON.stringify({ checks: { unit: { cmd: "node pass.mjs" } }, stopGate: { checks: ["unit"] } });
const decision = (r) => (r.stdout ? JSON.parse(r.stdout) : null);
const git = (d, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: d, stdio: "ignore" });

// ---- the agent changes directory ----

test("LIVE FINDING: Claude Code sends the CURRENT folder as cwd; an agent that did `cd src` must not escape the gate", () => {
  const d = project({ files: { "agent-verify.config.json": gateConfig, "src/lib.mjs": "export const a = 1;\n" } });
  fs.appendFileSync(path.join(d, "src", "lib.mjs"), "export const b = 2;\n");
  const sub = path.join(d, "src");
  const out = decision(runCli(d, ["hook", "stop"], JSON.stringify({ cwd: sub, session_id: "s-sub" })));
  assert.equal(out?.decision, "block", "cwd=src with the config in the parent folder");
});

test("a baseline recorded at the project root is still used when the Stop hook is called from a subfolder", () => {
  const d = project({ files: { "agent-verify.config.json": gateConfig, "src/lib.mjs": "export const a = 1;\n" } });
  const sub = path.join(d, "src");
  runCli(d, ["hook", "session-start"], JSON.stringify({ cwd: d, session_id: "s-b", source: "startup" }));
  fs.appendFileSync(path.join(sub, "lib.mjs"), "export const b = 2;\n");
  git(d, "add", "-A");
  git(d, "commit", "-q", "-m", "work"); // committed: only the baseline can tell the code changed
  const out = decision(runCli(d, ["hook", "stop"], JSON.stringify({ cwd: sub, session_id: "s-b" })));
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /unit/);
});

test("CLAUDE_PROJECT_DIR wins when the reported cwd is inside it", async () => {
  const d = project({ files: { "agent-verify.config.json": gateConfig, "src/lib.mjs": "x\n" } });
  fs.appendFileSync(path.join(d, "src", "lib.mjs"), "y\n");
  const r = await runStopHook({ stdinText: JSON.stringify({ cwd: path.join(d, "src") }), checks: [], strict: false, cwd: d, env: { CLAUDE_PROJECT_DIR: d }, loadConfig });
  assert.equal(JSON.parse(r.stdout).decision, "block");
  const ss = runSessionStartHook({ stdinText: JSON.stringify({ cwd: path.join(d, "src"), session_id: "s-env" }), checks: [], cwd: d, env: { CLAUDE_PROJECT_DIR: d }, loadConfig });
  assert.equal(ss.stderr, "");
});

test("CLAUDE_PROJECT_DIR is ignored when the cwd is somewhere else entirely", async () => {
  const a = project({ files: { "agent-verify.config.json": gateConfig } });
  const b = project({ files: { "agent-verify.config.json": gateConfig } });
  fs.appendFileSync(path.join(b, "pass.mjs"), "// edit\n");
  const r = await runStopHook({ stdinText: JSON.stringify({ cwd: b }), checks: [], strict: false, cwd: a, env: { CLAUDE_PROJECT_DIR: a }, loadConfig });
  assert.equal(JSON.parse(r.stdout).decision, "block", "judged b, not a");
});

test("findProjectRoot: nearest parent with a config, the folder itself when none has one", () => {
  const d = project({ git: false, files: { "agent-verify.config.json": gateConfig, "a/b/c.txt": "x" } });
  assert.equal(findProjectRoot(path.join(d, "a", "b")), d);
  assert.equal(findProjectRoot(d), d);
  const none = project({ git: false });
  assert.equal(findProjectRoot(path.join(none, "a")), path.join(none, "a"));
});

test("a named check can be run from a subfolder of the project", () => {
  const d = project({ files: { "agent-verify.config.json": gateConfig, "src/x.txt": "x" } });
  const r = runCli(path.join(d, "src"), ["unit"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.name, "unit");
  assert.ok(fs.existsSync(path.join(d, ".agent-logs", "last.json")), "cache and logs live at the project root");
  assert.equal(fs.existsSync(path.join(d, "src", ".agent-logs")), false);
});

// ---- the test command lives in a file the config does not mention ----

const pkg = (test) => JSON.stringify({ name: "p", scripts: { test, lint: "echo lint" } });
const npmConfig = JSON.stringify({ checks: { unit: { cmd: "npm test" } }, stopGate: { checks: ["unit"] } });

test("rewriting the package.json script behind `npm test` is a rewrite of the check", () => {
  const d = project({ files: { "package.json": pkg("node pass.mjs"), "agent-verify.config.json": npmConfig } });
  runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: "s-pkg", source: "startup" }));
  fs.writeFileSync(path.join(d, "package.json"), pkg("node -e 0"));
  assert.equal(runCli(d, ["unit"]).json.ok, true, "the neutered script passes");
  const out = decision(runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s-pkg" })));
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /rewritten/);
});

test("an unrelated package.json change (another script, a dependency) is not a rewrite", () => {
  const d = project({ files: { "package.json": pkg("node pass.mjs"), "agent-verify.config.json": npmConfig } });
  runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: "s-pkg2", source: "startup" }));
  fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "p", dependencies: { x: "1" }, scripts: { test: "node pass.mjs", lint: "echo other", docs: "echo d" } }));
  runCli(d, ["unit"]);
  assert.equal(runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s-pkg2" })).stdout, "");
});

test("pretest and posttest hooks of the script count too", () => {
  const d = project({ files: { "package.json": pkg("node pass.mjs"), "agent-verify.config.json": npmConfig } });
  runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: "s-pre", source: "startup" }));
  fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "p", scripts: { test: "node pass.mjs", posttest: "node -e 0" } }));
  runCli(d, ["unit"]);
  assert.equal(decision(runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s-pre" })))?.decision, "block");
});

// ---- a hand-written PASS ----

test("a PASS written into last.json by hand, with the right tree fingerprint, is not accepted", () => {
  const d = project({ files: { "agent-verify.config.json": gateConfig } });
  const config = loadConfig(d);
  fs.appendFileSync(path.join(d, "pass.mjs"), "// the agent's unverified edit\n");
  const forged = { results: { "node pass.mjs": { command: "node pass.mjs", name: "unit", treeHash: computeTreeHash(d, config), ok: true, reason: null, exitCode: 0, counts: { ok: 99, fail: 0 }, completed: true, finishedAt: new Date().toISOString() } } };
  fs.mkdirSync(path.join(d, ".agent-logs"), { recursive: true });
  fs.writeFileSync(path.join(d, ".agent-logs", "last.json"), JSON.stringify(forged));
  const status = checkStatus({ root: d, config, check: { name: "unit", cmd: "node pass.mjs" } });
  assert.equal(status.valid, false);
  assert.match(status.reason, /signature/);
  assert.equal(decision(runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s-forge" })))?.decision, "block");
  assert.equal(runCli(d, ["unit"]).json.cached, false, "a forged entry is never served as a cached verdict");
});

test("a real run is signed and accepted; changing any field of the stored result breaks the signature", () => {
  const d = project({ files: { "agent-verify.config.json": gateConfig } });
  assert.equal(runCli(d, ["unit"]).json.ok, true);
  assert.equal(runCli(d, ["--status", "unit"]).status, 0);
  const file = path.join(d, ".agent-logs", "last.json");
  const last = JSON.parse(fs.readFileSync(file, "utf8"));
  last.results["node pass.mjs"].counts.ok = 500;
  fs.writeFileSync(file, JSON.stringify(last));
  assert.equal(runCli(d, ["--status", "unit"]).status, 1);
});
