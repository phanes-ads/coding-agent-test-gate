import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeTreeHash } from "../src/hash.mjs";
import { DEFAULTS } from "../src/config.mjs";
import { detectChecks } from "../src/init.mjs";
import { commit, config, dirs, git, project, put, start, stop, suite, unit } from "./daily-helpers.mjs";
import { BIN, cleanup, runCli } from "./helpers.mjs";

// Findings of a review: runs at the same time, the command line, logs, init.
after(() => dirs.forEach(cleanup));

const cmd = (command, stopGate = {}) => JSON.stringify({ checks: { unit: { cmd: command } }, stopGate: { checks: ["unit"], ...stopGate } });
test("five that start in the same moment make one run, also when it fails", async () => {
  const d = project({ "test-gate.config.json": cmd("node slow.mjs"), "slow.mjs": 'import fs from "node:fs";\nfs.appendFileSync(process.env.COUNT_FILE, "x");\nsetTimeout(() => { console.log("FAIL a"); process.exitCode = 1; }, 8000);\n' });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "count-"));
  dirs.push(out);
  const env = { ...process.env, COUNT_FILE: path.join(out, "count") };
  const codes = await Promise.all(Array.from({ length: 5 }, () => new Promise((r) => spawn(process.execPath, [BIN, "unit"], { cwd: d, stdio: "ignore", env }).on("exit", r))));
  assert.deepEqual(codes, [1, 1, 1, 1, 1]);
  assert.equal(fs.readFileSync(env.COUNT_FILE, "utf8"), "x");
});

test("commands that are no check run as before; only a slip of the finger is refused", () => {
  const d = project({});
  assert.equal(runCli(d, ["unt"]).status, 2);
  assert.equal(runCli(d, ["unitt"]).status, 2);
  const far = runCli(d, ["deployment-xyz"]);
  assert.match(far.json.note, /no check is called "deployment-xyz"/);
  assert.equal(runCli(d, [":"]).status === 2, false);
  if (process.platform === "win32") {
    put(d, "units.cmd", "@echo OK a\r\n");
    for (const c of ["units.cmd", "units", "vol", "cls"]) assert.notEqual(runCli(d, [c]).status, 2, c);
  }
});

test("a check with the name of a shell command takes no arguments either", () => {
  const d = project({ "test-gate.config.json": JSON.stringify({ checks: { test: { cmd: "npm test" } } }) });
  assert.match(runCli(d, ["test", "a.test.mjs"]).stderr, /npm test -- a\.test\.mjs/);
  assert.notEqual(runCli(d, ["test", "-f", "a.test.mjs"]).status, 2);
});

test("a misspelled check in a subfolder is compared with the project around it", () => {
  const d = project({ "src/x.mjs": "" });
  assert.match(runCli(path.join(d, "src"), ["unti"]).stderr, /no check is called "unti" \(defined: unit\)/);
});

test("old logs of somebody else stay", () => {
  const d = project({ "test-gate.config.json": config({}, { logsDir: "logs" }) });
  for (let i = 10; i < 70; i++) put(d, `logs/2020-01-01T00-00-${i}-000Z-server.log`, "");
  unit(d);
  assert.equal(fs.readdirSync(path.join(d, "logs")).filter((f) => f.endsWith("-server.log")).length, 60);
});

test("monorepo: the first commit of a new nested folder keeps the pass", () => {
  const top = project({});
  put(top, "packages/a/test-gate.config.json", config());
  put(top, "packages/a/a.test.mjs", suite("one"));
  const a = path.join(top, "packages", "a");
  const was = computeTreeHash(a, DEFAULTS);
  commit(top);
  assert.equal(computeTreeHash(a, DEFAULTS), was);
});

test("init: a byte order mark, and a variable that is called test", () => {
  const found = (files) => detectChecks(project(files, { git: false }));
  assert.equal(found({ "package.json": "\ufeff" + JSON.stringify({ scripts: { test: "x" } }) }).unit.cmd, "npm test");
  assert.equal(found({ Makefile: "test := foo\n" }).unit, undefined);
});

test("quotes of a program inside double quotes get no note", () => {
  const d = project({});
  assert.equal(runCli(d, [`node -e "const a = 'x'; console.log(a)"`]).json.note, undefined);
});

test("behind the mark of a run that died, several starts are still one run", async () => {
  const d = project({ "test-gate.config.json": cmd("node slow.mjs"), "slow.mjs": 'import fs from "node:fs";\nfs.appendFileSync(process.env.COUNT_FILE, "x");\nsetTimeout(() => { console.log("FAIL a"); process.exitCode = 1; }, 8000);\n' });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "count-"));
  dirs.push(out);
  const env = { ...process.env, COUNT_FILE: path.join(out, "count") };
  const go = (...a) => new Promise((r) => spawn(process.execPath, [BIN, "unit", ...a], { cwd: d, stdio: "ignore", env }).on("exit", r));
  const first = go();
  const logs = path.join(d, ".agent-logs");
  const mark = () => (fs.existsSync(logs) ? fs.readdirSync(logs).find((f) => f.startsWith("running-")) : undefined);
  while (!mark() || !fs.existsSync(env.COUNT_FILE)) await new Promise((r) => setTimeout(r, 50));
  const [file, text] = [path.join(logs, mark()), fs.readFileSync(path.join(logs, mark()), "utf8")];
  await first;
  fs.rmSync(path.join(logs, "last.json"));
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(text), pid: spawnSync(process.execPath, ["-e", ""]).pid }));
  fs.writeFileSync(env.COUNT_FILE, "");
  await Promise.all([go(), go(), go()]);
  assert.equal(fs.readFileSync(env.COUNT_FILE, "utf8"), "x");
});
