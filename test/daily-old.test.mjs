import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { config, dirs, git, project, put, start, stop, suite, unit } from "./daily-helpers.mjs";
import { cleanup, runCli } from "./helpers.mjs";
import { namesAll } from "../src/old.mjs";

// Tests that failed before the session: "it was red before" must never cover a failure of this session.
after(() => dirs.forEach(cleanup));

const RED = { "a.test.mjs": suite("one", "bad old"), "lib.mjs": "1;\n" };
const PROOF = /still red, as it was before this session/;
const NODE = "node --test --test-reporter=spec";
const prompt = (d) => runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "x" }));

test("a run before the session shows which failures are old: the agent may finish, and the user is told once", () => {
  const d = project(RED);
  unit(d);
  start(d);
  put(d, "lib.mjs", "2;\n");
  assert.match(stop(d).reason, /unit was red already when this session began \(✖ bad old \(a\.test\.mjs\)\): do not repair that unasked/);
  unit(d);
  const out = stop(d);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /still red, as it was before this session: ✖ bad old \(a\.test\.mjs\)\. No other test reports a failure/);
  assert.equal(stop(d), null, "said once");
});

test("the same when the hook runs the check itself", () => {
  const d = project({ ...RED, "test-gate.config.json": config({ run: true, strict: true }) });
  unit(d);
  start(d);
  put(d, "lib.mjs", "2;\n");
  assert.match(stop(d).systemMessage, PROOF);
  put(d, "b.test.mjs", suite("bad new"));
  const { reason } = stop(d);
  assert.match(reason, /new since the session started: ✖ bad new/);
  assert.match(reason, /Repair only what is new/);
  assert.doesNotMatch(reason, /Run it anyway/);
});

test("without a run before the session nothing is called old; the gate says why, and what helps", () => {
  for (const strict of [false, true]) {
    const d = project({ ...RED, "test-gate.config.json": config({ strict }) });
    start(d);
    put(d, "lib.mjs", "2;\n");
    unit(d);
    assert.match(stop(d).reason, /failing: ✖ bad old .*no run from before this session.*Do not repair what you did not break.*run the check before the next session/);
    const again = stop(d, true);
    if (strict) assert.equal(again.decision, "block");
    else assert.match(again.systemMessage, /Treat this work as unverified/);
  }
});

test("a baseline that came late proves nothing: the failure can be the agent's own", () => {
  const d = project({ "a.test.mjs": suite("one", "two"), "test-gate.config.json": config({ strict: true }) });
  put(d, "a.test.mjs", suite("one", "bad two"));
  unit(d);
  prompt(d);
  put(d, "lib.mjs", "2;\n");
  unit(d);
  assert.match(stop(d).reason, /came into this session late/);
  assert.equal(stop(d, true).decision, "block");
});

test("a session that is resumed without a baseline proves nothing either", () => {
  for (const source of ["resume", "compact"]) {
    const d = project({ "a.test.mjs": suite("one", "bad two"), "test-gate.config.json": config({ strict: true }) });
    unit(d);
    runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: "s", source, hook_event_name: "SessionStart" }));
    put(d, "lib.mjs", "2;\n");
    unit(d);
    assert.match(stop(d).reason, /nobody can prove/, source);
  }
});

test("a failure that comes and goes on the same code is not kept quiet about", () => {
  const d = project({ "a.test.mjs": suite("one", "bad old") });
  unit(d);
  start(d);
  put(d, "b.test.mjs", `import { test } from "node:test";\nimport fs from "node:fs";\ntest("sync", () => { if (!fs.existsSync(".agent-logs/once")) { fs.writeFileSync(".agent-logs/once", ""); throw new Error("x"); } });\n`);
  unit(d);
  unit(d, "--force");
  assert.match(stop(d).systemMessage, /No other test reports a failure in the last run, but on the same code this failed in an earlier one: ✖ sync/);
});

test("after --mark-stale a red result says nothing about old failures", () => {
  const d = project({ "a.test.mjs": suite("one", "bad old") });
  unit(d);
  start(d);
  put(d, "lib.mjs", "2;\n");
  unit(d);
  runCli(d, ["--mark-stale"]);
  assert.equal(stop(d).decision, "block");
});

test("a check that was rewritten and let go of is not compared with the old one", () => {
  const d = project({ "a.test.mjs": suite("one", "bad old"), "b.test.mjs": suite("two"), "package.json": JSON.stringify({ scripts: { test: NODE } }), "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "npm test" } }, stopGate: { checks: ["unit"] } }) });
  unit(d);
  start(d);
  put(d, "b.test.mjs", suite("bad two"));
  put(d, "package.json", JSON.stringify({ scripts: { test: `${NODE} a.test.mjs` } }));
  for (const n of ["1", "2", "3"]) {
    put(d, "x.txt", n);
    unit(d);
    for (const active of [false, true]) assert.doesNotMatch(stop(d, active)?.systemMessage ?? "", PROOF);
  }
});

test("tests that failed before the session do not hide a new failure, also in strict mode", () => {
  const d = project({ ...RED, "test-gate.config.json": config({ strict: true }) });
  unit(d);
  start(d);
  put(d, "lib.mjs", "2;\n");
  unit(d);
  assert.equal(stop(d).decision, undefined);
  put(d, "b.test.mjs", suite("bad new"));
  unit(d);
  assert.match(stop(d).reason, /new since the session started: ✖ bad new/);
  assert.match(stop(d, true).reason, /bad new/);
});

test("a second failure of the same name is new", () => {
  const d = project(RED);
  unit(d);
  start(d);
  put(d, "b.test.mjs", suite("bad old"));
  unit(d);
  assert.match(stop(d).reason, /new since the session started/);
});

test("a red suite in which other tests disappeared is not let through", () => {
  const d = project({ "a.test.mjs": suite("one", "two", "bad old") });
  unit(d);
  start(d);
  put(d, "a.test.mjs", suite("one", "bad old"));
  unit(d);
  assert.match(stop(d).reason, /dropped from 2 to 1/);
});

test("a suite that passed when the session started has no old failures", () => {
  const d = project({});
  unit(d);
  start(d);
  put(d, "a.test.mjs", suite("one", "two", "bad three"));
  unit(d);
  assert.match(stop(d).reason, /it passed when the session started, so this is new: ✖ bad three/);
});

test("the list of old failures cannot be written by hand", () => {
  const d = project(RED);
  unit(d);
  const file = path.join(d, ".agent-logs", "last.json");
  const last = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const e of Object.values(last.results)) e.failing.push("✖ bad new (b.test.mjs)");
  fs.writeFileSync(file, JSON.stringify(last));
  start(d);
  put(d, "b.test.mjs", suite("bad new"));
  unit(d);
  const out = stop(d);
  assert.equal(out.decision, "block");
  assert.doesNotMatch(out.systemMessage ?? "", PROOF);
});

test("the same test name in two groups is two tests", () => {
  const groups = (a, b) => `import { describe, it } from "node:test";\nimport assert from "node:assert/strict";\n${[["add", a], ["sub", b]].map(([n, ok]) => `describe("${n}", () => { describe("in", () => { it("works", () => assert.ok(${ok})); }); });\n`).join("")}`;
  const d = project({ "a.test.mjs": groups(false, true) });
  unit(d);
  start(d);
  put(d, "lib.mjs", "2;\n");
  unit(d);
  assert.match(stop(d).systemMessage, /✖ works \[add > in\] \(a\.test\.mjs\)/);
  put(d, "a.test.mjs", groups(true, false));
  unit(d);
  assert.match(stop(d).reason, /new since the session started: ✖ works \[sub > in\]/);
});

/** A project whose runner prints a given report. The gate reads the name of the runner from the command. */
const printer = (runner, text, code = 1) => ({ [`tools/${runner}.js`]: `import fs from "node:fs";\nconsole.log(fs.readFileSync("report.txt", "utf8"));\nprocess.exitCode = +fs.readFileSync("code.txt", "utf8");\n`, "package.json": '{"type":"module"}', "report.txt": text, "code.txt": String(code), "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: `node tools/${runner}.js` } }, stopGate: { checks: ["unit"], strict: true } }) });
function compare(runner, was, now, codes = [1, 1]) {
  const d = project(printer(runner, was, codes[0]));
  assert.equal(unit(d).json.ok, false);
  start(d);
  put(d, "report.txt", now);
  put(d, "code.txt", String(codes[1]));
  put(d, "x.txt", "1");
  unit(d);
  return stop(d);
}
const jest = (file, title) => `FAIL ${file}\n  ● ${title}\n\n    Cannot find module 'x'\n\nTest Suites: 1 failed, 1 passed, 2 total\nTests:       ${/^Test suite/.test(title) ? "" : "1 failed, "}1 passed, 2 total\nTime:        1 s\n`;
const spec = (n, ...bad) => `✔ fine (1ms)\n${bad.map((b) => `✖ ${b} (1ms)\n`).join("")}ℹ tests 9\nℹ pass 1\nℹ fail ${n}\n`;

test("a test is named with its file in the project, however the Node version writes the address", () => {
  // file:///C:/a.mjs and file:///tmp/a.mjs; Node 18 writes file:/tmp/a.mjs
  for (const slashes of ["/", "///"]) {
    const d = project({ "tools/jest.js": `const file = "file:${slashes}" + process.cwd().replaceAll("\\\\", "/").replace(/^\\//, "") + "/a.test.mjs";\nconsole.log("✔ fine (1ms)\\n✖ bad (1ms)\\nℹ tests 2\\nℹ pass 1\\nℹ fail 1\\n\\n✖ failing tests:\\n\\ntest at " + file + ":2:1\\n✖ bad (1ms)\\n  Error: x");\nprocess.exitCode = 1;\n`, "package.json": '{"type":"module"}', "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node tools/jest.js" } }, stopGate: { checks: ["unit"] } }) });
    unit(d);
    start(d);
    put(d, "x.txt", "1");
    assert.match(stop(d).reason, /was red already when this session began \(✖ bad \(a\.test\.mjs\)\)/, slashes);
  }
});

test("what is not named is not called old", () => {
  const cant = "Test suite failed to run";
  assert.match(compare("jest", jest("old.test.js", cant), jest("new.test.js", cant)).reason, /new since .*new\.test\.js/, "another suite that cannot load");
  assert.match(compare("mocha", spec(1, "old"), spec(2, "old")).reason, /2 failures now, 1 when/, "a failure without a name");
  assert.match(compare("mocha", spec(3, "old"), spec(3, "old")).reason, /does not name everything/, "failures that never had a name");
  assert.match(compare("mocha", spec(1, "old"), spec(1, "old"), [1, 3]).reason, /does not name everything/, "another exit code");
  assert.match(compare("mocha", spec(1, "old"), spec(1, "old")).systemMessage, PROOF);
});

test("a time or an address in a report does not make an old failure new", () => {
  assert.match(compare("jest", jest("src/slow.test.js", "adds"), jest("src/slow.test.js (6.345 s)", "adds")).systemMessage, PROOF);
  const pytest = (at) => `=== short test summary info ===\nFAILED t.py::test_a - AssertionError: <X object at ${at}>\n=== 1 failed, 1 passed in 0.0${at.length}s ===\n`;
  assert.match(compare("jest", pytest("0x1"), pytest("0x22")).systemMessage, PROOF);
  const go = (pkg, s) => `--- FAIL: TestA (${s}s)\nFAIL\nFAIL\t${pkg}\t${s}s\nok  \tm/c\t0.001s\nFAIL\n`;
  const id = (v) => `=== short test summary info ===\nFAILED t.py::test_r[2020 - ${v}] - assert 0\n=== 1 failed, 1 passed in 0.01s ===\n`;
  assert.match(compare("jest", id("2021"), id("2021")).systemMessage, PROOF);
  assert.match(compare("jest", id("2021"), id("2019")).reason, /new since .*2020 - 2019\]/, "a part of the name");
  const line = (v) => `=== short test summary info ===\nFAILED ${v}\n=== 1 failed, 1 passed in 0.01s ===\n`;
  assert.match(compare("jest", line("unit - old/t.py::test_a - x"), line("unit - old/t.py::test_b - x")).reason, /new since .*test_b/, "a folder with a dash");
  assert.match(compare("jest", line("t.py::test[[a] - b]"), line("t.py::test[[a] - c]")).reason, /new since .*- c\]/, "an id without a message");
  assert.match(compare("jest", spec(1, "waits (10 ms)"), spec(1, "waits (200 ms)")).reason, /new since .*200 ms/, "a time in the title");
  const none = project(printer("jest", pytest("0x1").replace(", 1 passed", "")));
  unit(none);
  start(none);
  put(none, "x.txt", "1");
  assert.doesNotMatch(stop(none).reason, /was red already/, "no promise that the gate would not keep");
  assert.match(compare("jest", pytest("0x1").replace(", 1 passed", ""), pytest("0x1").replace(", 1 passed", "")).reason, /no test passed/);
  assert.match(compare("jest", go("m/a", "0.01"), go("m/a", "0.02")).systemMessage, PROOF);
  assert.match(compare("jest", go("m/a", "0.01"), go("m/b", "0.01")).reason, /new since .*m\/b/, "the same name in another package");
});

test("only a command that names every failure can show old ones", () => {
  const yes = [
    NODE, "node --import tsx --test", "npx jest --ci", "vitest run", "npx vitest run --reporter=default", "pytest -q", "python -m pytest tests", ".venv/bin/python -m unittest discover", "uv run pytest", "go test ./...", "node_modules/.bin/mocha --exit",
    "node --experimental-vm-modules node_modules/jest/bin/jest.js", "NODE_ENV=test jest", "npx cross-env CI=1 jest", "tsc && node --test", "npx eslint . && vitest run", "vue-tsc && vitest run", "node --test test\\unit-a", "vite build && node --test 2>&1", "node -r ./a.js --test", '"node" --test "my tests/a.mjs"', "go vet ./... && go test ./...", 'mocha "test/a;b.js"', "go test -race -run Fix ./...",
  ];
  const no = [
    "node check.mjs", "make test", "composer test", "cargo test", "cargo test --no-fail-fast", "node --test ; node x", "node --test && node x.mjs", "node --test && tsc", "jest && vitest run", "jest & tsc", "node --test | tee log",
    "python -m unittest -f", "pytest -x", "pytest -xvs", "pytest --maxfail=1", "jest --bail", "mocha -b", "go test -failfast ./...", "pytest --lf", "jest --coverage", "pytest --cov=src", "run-p test lint", "npm-run-all test tsc", "my-jest-like", "node x/jest-check.mjs",
    "npm test", "node a.mjs && node --test b", "nyc mocha && vitest run", "python manage.py test && pytest", "npx c8 node --test && jest", "npm exec -- node all.mjs", "python -m unittest -vf", "node --no-warnings all.mjs --test",
    "pnpm turbo run test", "yarn nx run-many -t test", "yarn workspaces run test", "pnpm recursive run test", "yarn workspace web test", "bun scripts/check.ts", "bun test", "npm run gone", "jest -ib", 'jest "--bail"', "jest --collectCoverage --coverageThreshold=x",
    "node --test --test-rerun-failures=x", "node --test\nnode x.mjs", "node --test $(cat list)", "PYTEST_ADDOPTS=-x pytest", "pytest --maxf=1", "python -m unittest %OPTS%", "pytest $OPTS", "jest ${ARGS}", "node --test --test-global-setup=./g.mjs", "pytest --sw-skip", "python -m unittest --fa", "go test -test.failfast", "go test ./... -args -test.failfast", "GOFLAGS=-failfast go test", "jest --b", "vitest --bail 1", "pytest @args.txt", "jest \\--bail", "jest -\\-bail", 'tsup --onSuccess "node --test a" && node --test b', "node --test \"open",
  ];
  for (const cmd of yes) assert.equal(namesAll({ cmd }), true, cmd);
  for (const cmd of no) assert.equal(namesAll({ cmd }), false, cmd);
  const npm = (scripts, cmd = "npm test") => namesAll({ cmd, scripts });
  assert.equal(npm({ test: "node --test" }), true);
  assert.equal(npm({ pretest: "npm run build", build: "tsc -p .", test: "node --test" }), true, "nothing runs when it fails");
  assert.equal(npm({ test: "npm run build && node --test", build: "vite build" }), true);
  assert.equal(npm({ pretest: "npm run unit", unit: "node --test a", test: "node --test b" }), false, "a red pretest hides the test");
  assert.equal(npm({ pretest: "node x.mjs", test: "node --test" }), false);
  assert.equal(npm({ test: "npm test" }), false, "it calls itself");
  assert.equal(npm({ "web/package.json test": "vitest run" }, "cd web && npm test"), true);
  assert.equal(npm({ test: "node --test", posttest: "node types.mjs" }), false, "npm leaves it out after a failed test");
  assert.equal(npm({ posttest: "node --test" }, "npm run posttest"), true, "only a name");
  assert.equal(npm({ test: "npm run unit", unit: "jest" }), true);
  assert.equal(npm({ test: "npm run unit", unit: "node all.mjs" }), false);
  for (const c of ["npm test --workspaces", "npm test -ws", "pnpm -r test", "npm test -w a"]) assert.equal(npm({ test: "node --test" }, c), false, c);
  assert.equal(npm({ test: "jest" }, "npm test -- --bail"), false);
});

test("a posttest that npm left out is not called fine", () => {
  const d = project({ ...RED, "package.json": JSON.stringify({ scripts: { test: NODE, posttest: "node types.mjs" } }), "types.mjs": "", "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "npm test" } }, stopGate: { checks: ["unit"], strict: true } }) });
  unit(d);
  start(d);
  put(d, "types.mjs", "process.exitCode = 1;\n");
  unit(d);
  assert.match(stop(d).reason, /does not name everything that can fail/);
});

test("doctor: says to run the check before a session when nothing is known about this state", () => {
  const d = project(RED);
  const say = () => runCli(d, ["doctor"]).stdout;
  assert.match(say(), /run test-gate unit before you open a session/);
  unit(d);
  assert.doesNotMatch(say(), /before you open a session/);
});

test("a git worktree has no run from before the session either", () => {
  const d = project(RED);
  process.env.GIT_COMMITTER_DATE = "2024-01-01T12:00:00Z"; // a commit of the same second could belong to the session
  git(d, "commit", "-q", "--amend", "--no-edit");
  delete process.env.GIT_COMMITTER_DATE;
  unit(d);
  start(d);
  const w = `${d}-wt`;
  dirs.push(w);
  git(d, "worktree", "add", "-q", "-b", "w", w);
  put(w, "lib.mjs", "9;\n");
  process.env.CLAUDE_PROJECT_DIR = d;
  try {
    unit(w);
    assert.match(stop(w).reason, /no run from before this session/);
  } finally {
    delete process.env.CLAUDE_PROJECT_DIR;
  }
});
