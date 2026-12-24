import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { baselinePath } from "../src/baseline.mjs";
import { DEFAULTS } from "../src/config.mjs";
import { computeTreeHash, ignorer } from "../src/hash.mjs";
import { detectChecks } from "../src/init.mjs";
import { dirs, commit, config, git, project, put, start, stop, suite, unit } from "./daily-helpers.mjs";
import { BIN, cleanup, makeProject, runCli } from "./helpers.mjs";

// The same for the tool around the gate: runs that prove nothing new, setup, messages, housekeeping.
after(() => dirs.forEach(cleanup));

// ---- what needs no new run ----
test("ignoreFiles: editing documentation keeps the pass, editing code does not", () => {
  const d = project({ "README.md": "a\n", "docs/deep/x.txt": "a\n", "test-gate.config.json": config({}, { ignoreFiles: ["*.md", "docs/**"] }) });
  unit(d);
  start(d);
  put(d, "README.md", "b\n");
  put(d, "docs/deep/x.txt", "b\n");
  put(d, "sub/NOTES.md", "new\n");
  assert.equal(stop(d), null);
  assert.equal(unit(d).json.cached, true);
  put(d, "docs.mjs", "1;\n");
  assert.equal(stop(d).decision, "block");
});

test("ignoreFiles: widening the list during a session is a changed check", () => {
  const d = project({ "lib.mjs": "1;\n" });
  start(d);
  put(d, "test-gate.config.json", config({}, { ignoreFiles: ["*.mjs"] }));
  unit(d);
  assert.match(stop(d).reason, /rewritten: .*ignoreFiles was null, now \["\*\.mjs"\]/);
});

test("ignoreFiles: how patterns match", () => {
  const is = (pattern, file) => ignorer([pattern])(file);
  for (const [p, f] of [["*.md", "a.md"], ["*.md", "x/y/a.md"], ["docs/", "docs/a/b.js"], ["docs/**", "docs/a"], ["./docs/*.txt", "docs/a.txt"], ["**/gen/*.js", "gen/a.js"], ["**/gen/*.js", "a/b/gen/a.js"], ["a?.txt", "ab.txt"], ["LICENSE", "x/LICENSE"], ["a+b(1).txt", "a+b(1).txt"]]) assert.equal(is(p, f), true, `${p} ${f}`);
  for (const [p, f] of [["*.md", "a.mdx"], ["docs/", "src/docs/a"], ["docs\\**", "src/docs/a"], ["docs/*.txt", "docs/a/b.txt"], ["docs/**", "docs2/a"], ["a.c", "abc"], ["**", "test-gate.config.json"], ["*.json", "pkg/test-gate.config.json"]]) assert.equal(is(p, f), false, `${p} ${f}`);
  assert.equal(ignorer([])("a.md"), false);
});

test("ignoreFiles also works without git, and a wrong value is an error", () => {
  const d = project({ "a.md": "a", "test-gate.config.json": config({}, { ignoreFiles: ["*.md"] }) }, { git: false });
  const cfg = { ...DEFAULTS, ignoreFiles: ["*.md"] };
  const was = computeTreeHash(d, cfg);
  put(d, "a.md", "b");
  assert.equal(computeTreeHash(d, cfg), was);
  put(d, "test-gate.config.json", config({}, { ignoreFiles: "*.md" }));
  assert.match(unit(d).stderr, /ignoreFiles must be an array/);
});

test("monorepo: committing the tested content keeps the pass; a commit next door does not", () => {
  const top = project({ "packages/a/test-gate.config.json": config(), "packages/a/a.test.mjs": suite("one"), "packages/b/x.mjs": "1;\n" });
  const a = path.join(top, "packages", "a");
  start(a);
  put(a, "lib.mjs", "1;\n");
  unit(a);
  assert.equal(stop(a), null);
  commit(top);
  assert.equal(stop(a), null, "the same content, now committed");
  put(top, "packages/b/x.mjs", "2;\n");
  commit(top);
  assert.equal(stop(a).decision, "block");
});

// ---- a run that is still going on ----
const SLOW = `import fs from "node:fs";\nfs.appendFileSync(process.env.COUNT_FILE, "x");\nwhile (!fs.existsSync(process.env.COUNT_FILE + ".go")) await new Promise((r) => setTimeout(r, 50));\nconsole.log("OK a");\n`;
test("a check that is running is not started twice: the gate says so, and the second call waits for the first", async () => {
  const d = project({ "slow.mjs": SLOW, "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node slow.mjs" } } }) });
  const count = path.join(makeProject({ git: false }), "count");
  dirs.push(path.dirname(count));
  start(d);
  put(d, "lib.mjs", "1;\n");
  assert.match(stop(d).reason, /no cached result/);
  process.env.COUNT_FILE = count;
  const first = spawn(process.execPath, [BIN, "unit"], { cwd: d, stdio: "ignore" });
  const ended = new Promise((r) => first.on("exit", r));
  while (!fs.existsSync(count)) await new Promise((r) => setTimeout(r, 50));
  const { reason } = stop(d, true);
  assert.match(reason, /it is running, started \d+ s ago/);
  assert.match(reason, /does not start a second one/);
  let said = "";
  const second = spawn(process.execPath, [BIN, "unit"], { cwd: d, stdio: ["ignore", "pipe", "ignore"] });
  second.stdout.on("data", (c) => (said += c));
  const over = new Promise((r) => second.on("close", r));
  // the first ends only now, long after the second has started: no speed of the computer decides this
  await new Promise((r) => setTimeout(r, 5000));
  assert.equal(said, "", "it waits");
  fs.writeFileSync(count + ".go", "");
  await over;
  const told = JSON.parse(said);
  assert.equal(told.ok, true);
  assert.equal(told.waited ?? told.cached, true);
  assert.equal(await ended, 0);
  assert.equal(fs.readFileSync(count, "utf8"), "x", "one run");
  assert.equal(stop(d, true), null);
  assert.deepEqual(fs.readdirSync(path.join(d, ".agent-logs")).filter((f) => f.startsWith("running-")), []);
});

test("the mark of a run that died keeps nobody waiting", () => {
  const d = project({});
  unit(d);
  const logs = path.join(d, ".agent-logs");
  put(d, "lib.mjs", "1;\n");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const treeHash = computeTreeHash(d, DEFAULTS);
  // the name of the mark is an inner matter: take it from a run
  const probe = spawn(process.execPath, [BIN, "unit"], { cwd: d, stdio: "ignore" });
  let mark;
  for (let i = 0; i < 400 && !mark; i++) {
    mark = fs.readdirSync(logs).find((f) => f.startsWith("running-"));
    if (!mark) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.ok(mark);
  return new Promise((r) => probe.on("exit", r)).then(() => {
    put(d, "lib.mjs", "2;\n");
    const now = computeTreeHash(d, DEFAULTS);
    assert.notEqual(now, treeHash);
    fs.writeFileSync(path.join(logs, mark), JSON.stringify({ pid: dead, treeHash: now, startedAt: Date.now(), limit: 600_000 }));
    const r = unit(d).json;
    assert.equal(r.ok, true);
    assert.equal(r.waited, undefined);
  });
});

// ---- init ----
const found = (files) => detectChecks(project(files, { git: false }));
const pkg = (scripts, more = {}) => ({ "package.json": JSON.stringify({ scripts, ...more }) });
test("init: bun runs the script, not its own test runner", () => {
  const c = found({ ...pkg({ test: "vitest run", build: "vite build", lint: "eslint ." }), "bun.lock": "" });
  assert.deepEqual([c.unit.cmd, c.build.cmd, c.lint.cmd], ["bun run test", "bun run build", "bun lint"]);
});

test("init: usual script names, and none that never ends", () => {
  assert.equal(found(pkg({ "test:unit": "vitest run", "type-check": "tsc" })).unit.cmd, "npm run test:unit");
  assert.equal(found(pkg({ "test:unit": "vitest run", "type-check": "tsc" })).typecheck.cmd, "npm run type-check");
  assert.equal(found(pkg({ test: "jest --watch", "test:ci": "jest" })).unit.cmd, "npm run test:ci");
  assert.equal(found(pkg({ test: "jest --watch" })).unit, undefined);
  assert.equal(found(pkg({ test: "jest --watchAll=false" })).unit.cmd, "npm test");
  assert.equal(found(pkg({ test: "x" }, { packageManager: "pnpm@9.1.0" })).unit.cmd, "pnpm test");
});

test("init: other languages get the standard command of their tool", () => {
  const own = (name) => (process.platform === "win32" ? `.\\${name}` : `./${name}`);
  for (const [files, cmd] of [
    [{ "requirements-dev.txt": "pytest==8\n" }, "python -m pytest"],
    [{ "pyproject.toml": '[dependency-groups]\ndev = ["pytest"]\n', "uv.lock": "" }, "uv run python -m pytest"],
    [{ "pyproject.toml": '[tool.poetry.group.dev.dependencies]\npytest = "*"\n', "poetry.lock": "" }, "poetry run python -m pytest"],
    [{ "pom.xml": "<project/>" }, "mvn test"],
    [{ "pom.xml": "<project/>", mvnw: "" }, `${own("mvnw")} test`],
    [{ "build.gradle.kts": "", gradlew: "" }, `${own("gradlew")} test`],
    [{ "App.sln": "" }, "dotnet test"],
    [{ Gemfile: 'gem "rspec"\n' }, "bundle exec rspec"],
    [{ "composer.json": '{"scripts":{"test":"phpunit"}}' }, "composer test"],
    [{ "phpunit.xml.dist": "" }, "php vendor/bin/phpunit"],
    [{ "deno.json": '{"tasks":{"test":"deno test -A"}}' }, "deno task test"],
    [{ "deno.json": "{}" }, "deno test"],
    [{ Makefile: "build:\n\tx\ntest: build\n\ty\n" }, "make test"],
  ]) assert.equal(found(files).unit?.cmd, cmd, JSON.stringify(files));
});

test("init: when nothing fits, the error shows the scripts there are and a config to copy", () => {
  const d = project(pkg({ verify: "x", e2e: "y" }));
  fs.rmSync(path.join(d, "test-gate.config.json"));
  const { stderr } = runCli(d, ["init"]);
  assert.match(stderr, /these scripts: verify, e2e/);
  JSON.parse(stderr.split("\n")[1]);
});

// ---- the command line ----
test("a misspelled check names the ones that exist", () => {
  const d = project({});
  for (const args of [["unti"], ["--status", "unti"]]) {
    const r = runCli(d, args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no check is called "unti" \(defined: unit\)/);
  }
  assert.equal(runCli(d, ["node"]).status, 0, "a program is a program");
});

test("a check with arguments says how to run a part of it", () => {
  const d = project({ "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "npm test" } } }) });
  assert.match(unit(d, "a.test.mjs").stderr, /test-gate "npm test -- a\.test\.mjs"/);
});

test("above a monorepo the report says where the config is", () => {
  const d = project({ "packages/a/test-gate.config.json": config() });
  fs.rmSync(path.join(d, "test-gate.config.json"));
  assert.match(unit(d).json.note, /There is one in packages\/a/);
});

test("-- behind a command stays in the command", () => {
  const d = project({ "args.mjs": "console.log(process.argv.slice(2).join('|'))\n" });
  assert.equal(runCli(d, ["node", "args.mjs", "--", "--name=x"]).json.command, "node args.mjs -- --name=x");
  assert.equal(runCli(d, ["--", "node args.mjs"]).json.command, "node args.mjs");
});

test("single quotes are pointed out on Windows, where they are no quotes, and nowhere else", () => {
  const d = project({});
  assert.match(runCli(d, ["node --test --test-name-pattern='no such'"]).json.note ?? "none", process.platform === "win32" ? /use double quotes/ : /^none$/);
  assert.equal(runCli(d, ['node -e "console.log(\'it\')"']).json.note, undefined);
});

test("a tracked file that changes during the check is not to be ignored by git", () => {
  const d = project({ "fmt.mjs": 'import fs from "node:fs"; fs.appendFileSync("code.txt", "x"); console.log("OK a");\n', "code.txt": "a", "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node fmt.mjs" } } }) });
  const r = unit(d).json;
  assert.match(r.notProof, /code\.txt.*run the formatter first/);
  assert.doesNotMatch(r.notProof, /gitignore/);
});

// ---- housekeeping ----
test("the logs folder ignores itself, and old logs go", () => {
  const d = project({});
  unit(d);
  assert.equal(git(d, "status", "--porcelain"), "");
  const logs = path.join(d, ".agent-logs");
  const old = Array.from({ length: 70 }, (_, i) => `2020-01-01T00-00-${i + 10}-000Z-unit.log`);
  for (const f of old) fs.writeFileSync(path.join(logs, f), "");
  const last = JSON.parse(fs.readFileSync(path.join(logs, "last.json"), "utf8"));
  fs.writeFileSync(path.join(logs, "last.json"), JSON.stringify({ ...last, logs: [...old, ...last.logs] }));
  fs.writeFileSync(path.join(logs, "mine.log"), "");
  put(d, "lib.mjs", "1;\n");
  const { logPath } = unit(d).json;
  const left = fs.readdirSync(logs).filter((f) => f.endsWith(".log"));
  assert.equal(left.length, 51, "50 logs and the file that is not ours");
  assert.ok(left.includes("mine.log"));
  assert.ok(fs.existsSync(path.join(d, logPath)));
});

test("init in a repository asks for no .gitignore line", () => {
  const d = project(pkg({ test: "node --test" }));
  assert.equal(runCli(d, ["init", "--force"]).json.note, null);
});

test("doctor: no config, no session yet, working", () => {
  const d = project({});
  assert.match(runCli(d, ["doctor"]).stdout, /session {3}NONE YET/);
  assert.equal(runCli(d, ["doctor"]).status, 1);
  runCli(d, ["hook", "install", "claude", "--check=unit"]);
  start(d);
  unit(d);
  const r = runCli(d, ["doctor"]);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /unit \(required\): node --test .*- passed on exactly this code/);
  assert.match(r.stdout, /hook {6}claude: /);
  assert.match(r.stdout, /last saw a session here just now/);
  fs.rmSync(path.join(d, "test-gate.config.json"));
  assert.match(runCli(d, ["doctor"]).stdout, /MISSING/);
  assert.ok(fs.existsSync(baselinePath(d, "s")), "it changed nothing");
});
