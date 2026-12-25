import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanup, makeProject, runCli } from "./helpers.mjs";

// `test-gate ci --unnoticed`: the new tests on the old code
const dirs = [];
after(() => dirs.forEach(cleanup));
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString();
const T = (body, what = "add", from = "../src/m.mjs") => `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { ${what} } from "${from}";\ntest("t", () => ${body});\n`;
const put = (d, f, text) => (fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }), fs.writeFileSync(path.join(d, f), text));
const OLD = "export const add = (a, b) => a + b;\n";
const FIXED = "export const add = (a, b) => Number(a) + Number(b);\n";
const project = (files = {}) => {
  const d = makeProject({ files: { "src/m.mjs": OLD, "test/m.test.mjs": T("assert.equal(add(2, 2), 4)"), "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node --test" } } }), ".gitignore": ".agent-logs/\nnode_modules/\n", ...files } });
  dirs.push(d);
  git(d, "branch", "base");
  return d;
};
const ci = (d, ...a) => (git(d, "add", "-A"), git(d, "commit", "-q", "-m", "work"), runCli(d, ["ci", "--base=base", "--unnoticed", ...a]));

test("unnoticed: a fix without a test is told, and is not a problem", () => {
  const d = project();
  put(d, "src/m.mjs", FIXED);
  const summary = path.join(d, ".git", "summary.md");
  process.env.GITHUB_STEP_SUMMARY = summary;
  let r;
  try {
    r = ci(d);
  } finally {
    delete process.env.GITHUB_STEP_SUMMARY;
  }
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.newTests.noticed, false);
  assert.deepEqual(r.json.newTests.files, ["src/m.mjs"]);
  assert.match(r.stderr, /NO CHECK NOTICES THIS CHANGE: unit also pass with the code as it was before \(src\/m\.mjs\)/);
  assert.match(fs.readFileSync(summary, "utf8"), /### test-gate\n\n {4}NO CHECK NOTICES THIS CHANGE/);
});

test("unnoticed: a fix with a test that fails on the old code is quiet", () => {
  const d = project();
  put(d, "src/m.mjs", FIXED);
  put(d, "test/fix.test.mjs", T(`assert.equal(add("2", 2), 4)`));
  const r = ci(d);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.newTests.noticed, true);
  assert.deepEqual(r.json.notes, []);
});

test("unnoticed: a new test that proves nothing about the fix does not help", () => {
  const d = project();
  put(d, "src/m.mjs", FIXED);
  put(d, "test/fix.test.mjs", T("assert.equal(add(3, 3), 6)"));
  assert.equal(ci(d).json.newTests.noticed, false);
});

test("unnoticed: a new file that a new test imports is noticed", () => {
  const d = project();
  put(d, "src/new.mjs", "export const two = 2;\n");
  put(d, "test/new.test.mjs", T("assert.equal(two, 2)", "two", "../src/new.mjs"));
  assert.equal(ci(d).json.newTests.noticed, true);
});

test("unnoticed: a new file without a test is not", () => {
  const d = project();
  put(d, "src/new.mjs", "export const two = 2;\n");
  assert.deepEqual(ci(d).json.newTests.files, ["src/new.mjs"]);
});

test("unnoticed: tests, docs, ignored files and the setup are not code", () => {
  const d = project({ "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node --test" } }, ignoreFiles: ["notes/**"] }) });
  put(d, "test/more.test.mjs", T("assert.equal(add(1, 1), 2)"));
  put(d, "README.md", "x\n");
  put(d, "notes/a.js", "x\n");
  put(d, "package.json", "{}\n");
  assert.equal(ci(d).json.newTests, null);
});

test("unnoticed: a check whose script is new runs on the old code too, and does not look like a test that noticed", () => {
  const d = project({ "package.json": JSON.stringify({ scripts: {} }) });
  put(d, "src/m.mjs", FIXED);
  put(d, "package.json", JSON.stringify({ scripts: { smoke: "node --test" } }));
  put(d, "test-gate.config.json", JSON.stringify({ checks: { unit: { cmd: "node --test" }, smoke: { cmd: "npm run -s smoke" } } }));
  const r = ci(d);
  assert.deepEqual(r.json.newTests.checks.map((c) => [c.name, c.ok]), [["unit", true], ["smoke", true]]);
});

test("unnoticed: one of several checks is enough, a red change is not looked at, and without the option nothing is added", () => {
  const d = project();
  put(d, "test-gate.config.json", JSON.stringify({ checks: { lint: { cmd: "node pass.mjs" }, unit: { cmd: "node --test" } } }));
  put(d, "src/m.mjs", FIXED);
  put(d, "test/fix.test.mjs", T(`assert.equal(add("2", 2), 4)`));
  assert.equal(ci(d).json.newTests.noticed, true);
  assert.equal("newTests" in runCli(d, ["ci", "--base=base"]).json, false);
  put(d, "src/m.mjs", "export const add = () => 0;\n");
  assert.equal(ci(d).json.newTests, null);
});

test("unnoticed: the project in a subfolder, and nothing is left behind", () => {
  const d = makeProject({ files: { "web/src/m.mjs": OLD, "web/test/m.test.mjs": T("assert.equal(add(2, 2), 4)"), "web/test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node --test" } } }), ".gitignore": ".agent-logs/\n" } });
  dirs.push(d);
  git(d, "branch", "base");
  put(d, "web/src/m.mjs", FIXED);
  put(d, "other.js", "1\n");
  git(d, "add", "-A");
  git(d, "commit", "-q", "-m", "work");
  const own = fs.mkdtempSync(path.join(os.tmpdir(), "tg-own-"));
  dirs.push(own);
  const keep = ["TMPDIR", "TEMP", "TMP"].map((k) => [k, process.env[k]]);
  for (const [k] of keep) process.env[k] = own;
  let r;
  try {
    r = runCli(path.join(d, "web"), ["ci", "--base=base", "--unnoticed"]);
  } finally {
    for (const [k, v] of keep) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  assert.deepEqual(r.json.newTests.files, ["web/src/m.mjs"]);
  assert.equal(r.json.newTests.noticed, false);
  assert.deepEqual(fs.readdirSync(own).filter((f) => f.startsWith("test-gate-ci-")), []);
});

test("unnoticed: a file that became a folder is a note at most, never an error", () => {
  const d = project({ "src/tools": "old\n" });
  fs.rmSync(path.join(d, "src/tools"));
  put(d, "src/tools/tools.test.mjs", T("assert.equal(add(1, 1), 2)", "add", "../m.mjs"));
  put(d, "src/m.mjs", FIXED);
  const r = ci(d);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.ok, true);
});

test("unnoticed: tests that cannot run in the copy tell nothing, and that is said", () => {
  const d = project({ ".gitignore": ".agent-logs/\ndist/\n", "test/m.test.mjs": `import "../dist/x.mjs";\n` + T("assert.equal(add(2, 2), 4)") });
  put(d, "dist/x.mjs", "");
  put(d, "test/useless.test.mjs", `import "../dist/x.mjs";\n` + T("assert.equal(1, 1)", "add"));
  put(d, "src/m.mjs", FIXED);
  const r = ci(d);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.newTests.noticed, null);
  assert.match(r.stderr, /cannot tell whether a test notices this change: unit/);
});

test("unnoticed: settings of tools are not code", () => {
  const d = project();
  for (const f of ["tsconfig.json", ".eslintrc.json", "eslint.config.mjs", "Dockerfile", ".gitlab-ci.yml", ".claude/settings.json"]) put(d, f, "{}\n");
  assert.equal(ci(d).json.newTests, null);
});
