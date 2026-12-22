import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { detectChecks } from "../src/init.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

const dirs = [];
const project = (files) => {
  const d = makeProject({ git: false, files });
  dirs.push(d);
  return d;
};
after(() => dirs.forEach(cleanup));

const pkg = (scripts) => ({ "package.json": JSON.stringify({ name: "x", scripts }) });

test("package.json scripts become checks (npm)", () => {
  const d = project(pkg({ test: "node --test", lint: "eslint .", build: "tsc", typecheck: "tsc --noEmit" }));
  assert.deepEqual(detectChecks(d), {
    unit: { cmd: "npm test" },
    lint: { cmd: "npm run lint" },
    typecheck: { cmd: "npm run typecheck" },
    build: { cmd: "npm run build" },
  });
});

test("the package manager follows the lock file", () => {
  assert.equal(detectChecks(project({ ...pkg({ test: "vitest", lint: "x" }), "pnpm-lock.yaml": "" })).lint.cmd, "pnpm lint");
  assert.equal(detectChecks(project({ ...pkg({ test: "vitest" }), "yarn.lock": "" })).unit.cmd, "yarn test");
});

test("npm's 'no test specified' placeholder is not a check", () => {
  const d = project(pkg({ test: 'echo "Error: no test specified" && exit 1', build: "tsc" }));
  assert.deepEqual(Object.keys(detectChecks(d)), ["build"]);
});

test("pytest, Go and Cargo projects get their standard command", () => {
  assert.equal(detectChecks(project({ "pytest.ini": "[pytest]\n" })).unit.cmd, "python -m pytest");
  assert.equal(detectChecks(project({ "pyproject.toml": "[tool.pytest.ini_options]\n" })).unit.cmd, "python -m pytest");
  assert.equal(detectChecks(project({ "go.mod": "module x\n" })).unit.cmd, "go test ./...");
  assert.equal(detectChecks(project({ "Cargo.toml": "[package]\n" })).unit.cmd, "cargo test");
});

test("a broken package.json does not crash detection", () => {
  assert.deepEqual(detectChecks(project({ "package.json": "{ nope" })), {});
});

test("CLI init writes the config and refuses to overwrite it", () => {
  const d = project(pkg({ test: "node --test" }));
  const r = runCli(d, ["init"]);
  assert.equal(r.status, 0);
  assert.deepEqual(r.json.checks, ["unit"]);
  assert.equal(r.json.note, "add .agent-logs/ to .gitignore");
  const written = JSON.parse(fs.readFileSync(path.join(d, "agent-verify.config.json"), "utf8"));
  assert.equal(written.checks.unit.cmd, "npm test");

  const again = runCli(d, ["init"]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /already exists/);
  assert.equal(runCli(d, ["init", "--force"]).status, 0);
});

test("init stays quiet about .gitignore when the logs folder is already ignored", () => {
  const d = project({ ...pkg({ test: "node --test" }), ".gitignore": "node_modules\n.agent-logs/\n" });
  assert.equal(runCli(d, ["init"]).json.note, null);
});

test("init in a project with nothing detectable is a clear error", () => {
  const d = project({});
  const r = runCli(d, ["init"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /could not detect any check/);
});

test("a bun project gets bun commands", () => {
  assert.equal(detectChecks(project({ ...pkg({ test: "bun test", lint: "x" }), "bun.lockb": "" })).lint.cmd, "bun lint");
  assert.equal(detectChecks(project({ ...pkg({ test: "bun test" }), "bun.lock": "" })).unit.cmd, "bun test");
});
