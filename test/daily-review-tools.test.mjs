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

// Findings of a review: the copy for --before, the command line, logs, init.
after(() => dirs.forEach(cleanup));

const cmd = (command, stopGate = {}) => JSON.stringify({ checks: { unit: { cmd: command } }, stopGate: { checks: ["unit"], ...stopGate } });
const PROOF = /still red, as it was before/;
/** The agent does what the gate tells it, up to the last answer. */
function finish(d) {
  unit(d);
  stop(d);
  const before = unit(d, `--before=${git(d, "rev-parse", "HEAD")}`);
  const end = stop(d, true);
  return { before: before.json, end, says: end.reason ?? end.systemMessage };
}

/** A runner that prints what a tool would print. */
const print = (text, code = 1) => `console.log(${JSON.stringify(text)}); process.exitCode = ${code};\n`;
const spec = (...bad) => `✔ fine (1ms)\n${bad.map((b) => `✖ ${b} (1ms)\n`).join("")}ℹ tests 9\nℹ pass 1\nℹ fail `;

test("an old commit that fails without naming a test accuses nobody", () => {
  const d = project({ "test-gate.config.json": cmd("node print.mjs"), "print.mjs": "process.exitCode = 1;\n" });
  start(d);
  put(d, "print.mjs", print(spec("x") + "1\n"));
  const { says } = finish(d);
  assert.match(says, /without naming a test, so nothing can be compared/);
  assert.doesNotMatch(says, /none of these failed/);
});

test("--before without a commit means the start of the session, and says so when it is another one", () => {
  const d = project({ "lib.mjs": "1;\n" });
  start(d);
  const first = git(d, "rev-parse", "HEAD");
  put(d, "b.test.mjs", suite("bad new"));
  commit(d);
  assert.equal(unit(d, "--before").json.before, first);
  assert.match(unit(d, "--before=HEAD").json.meaning, /this is another one/);
});

test("a check that replaces node_modules does not break --before, and the real folder stays", () => {
  const d = project({ "test-gate.config.json": cmd("node swap.mjs"), "swap.mjs": `import fs from "node:fs";\nfs.rmSync("node_modules/x", { recursive: true, force: true });\nfs.mkdirSync("node_modules/x");\nfs.writeFileSync("node_modules/x/i.js", "new");\nconsole.log("OK a");\n` });
  put(d, "node_modules/x/i.js", "mine");
  put(d, ".env", "A=1\n");
  const r = unit(d, "--before=HEAD");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(d, "node_modules/x/i.js"), "utf8"), "mine");
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(`test-gate-before-`) && fs.existsSync(path.join(os.tmpdir(), f, "tree", "swap.mjs"))), []);
});

test("what a killed --before left behind is removed by the next one, without following its links", { timeout: 60_000 }, async () => {
  const d = project({ "test-gate.config.json": cmd("node wait.mjs"), "wait.mjs": "setTimeout(() => {}, +(process.env.WAIT_MS ?? 0));\n" });
  put(d, "node_modules/x/i.js", "mine");
  const child = spawn(process.execPath, [BIN, "unit", "--before=HEAD"], { cwd: d, stdio: "ignore", env: { ...process.env, WAIT_MS: "20000" } });
  const left = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(`test-gate-before-${child.pid}-`));
  while (!left().length || !fs.existsSync(path.join(os.tmpdir(), left()[0], "tree", "node_modules", "x"))) await new Promise((r) => setTimeout(r, 50));
  const gone = new Promise((r) => child.on("exit", r));
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  else child.kill("SIGKILL");
  await gone;
  assert.equal(left().length, 1);
  unit(d, "--before=HEAD");
  assert.deepEqual(left(), []);
  assert.equal(fs.readFileSync(path.join(d, "node_modules/x/i.js"), "utf8"), "mine");
});

test("the hook asks for the state before the session once, within the limit of the check, also when that runs out of time", () => {
  const d = project({
    "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node print.mjs", timeoutMs: 10000 } }, stopGate: { run: true } }),
    "print.mjs": "setTimeout(() => {}, 90000);\n",
  });
  start(d);
  put(d, "print.mjs", print(spec("x") + "1\n"));
  const began = Date.now();
  assert.equal(stop(d).decision, "block");
  assert.ok(Date.now() - began < 60_000);
  const at = () => Object.values(JSON.parse(fs.readFileSync(path.join(d, ".agent-logs", "last.json"), "utf8")).before)[0].finishedAt;
  const first = at();
  put(d, "x.txt", "2");
  stop(d);
  assert.equal(at(), first);
});

test("five that start in the same moment make one run, also when it fails", async () => {
  const d = project({ "test-gate.config.json": cmd("node slow.mjs"), "slow.mjs": 'import fs from "node:fs";\nfs.appendFileSync(process.env.COUNT_FILE, "x");\nsetTimeout(() => { console.log("FAIL a"); process.exitCode = 1; }, 8000);\n' });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "count-"));
  dirs.push(out);
  const env = { ...process.env, COUNT_FILE: path.join(out, "count") };
  const codes = await Promise.all(Array.from({ length: 5 }, () => new Promise((r) => spawn(process.execPath, [BIN, "unit"], { cwd: d, stdio: "ignore", env }).on("exit", r))));
  assert.deepEqual(codes, [1, 1, 1, 1, 1]);
  assert.equal(fs.readFileSync(env.COUNT_FILE, "utf8"), "x");
});

test("a worktree entered later: its old failures are recognised", () => {
  const d = project({ "a.test.mjs": suite("one", "bad old") });
  process.env.GIT_COMMITTER_DATE = "2024-01-01T12:00:00Z"; // a commit of the same second could belong to the session
  git(d, "commit", "-q", "--amend", "--no-edit");
  delete process.env.GIT_COMMITTER_DATE;
  start(d);
  const w = `${d}-wt`;
  dirs.push(w);
  git(d, "worktree", "add", "-q", "-b", "w", w);
  put(w, "lib.mjs", "9;\n");
  process.env.CLAUDE_PROJECT_DIR = d; // where the session was opened
  try {
    assert.equal(stop(w).decision, "block");
    unit(w);
    assert.match(stop(w, true).reason, /--before=/);
    unit(w, "--before");
    assert.match(stop(w, true).systemMessage, PROOF);
  } finally {
    delete process.env.CLAUDE_PROJECT_DIR;
  }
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
