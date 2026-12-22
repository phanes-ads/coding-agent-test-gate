import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { computeTreeHash } from "../src/hash.mjs";
import { DEFAULTS } from "../src/config.mjs";
import { makeProject, cleanup } from "./helpers.mjs";

const dirs = [];
const project = (opts) => {
  const d = makeProject(opts);
  dirs.push(d);
  return d;
};
after(() => dirs.forEach(cleanup));

test("the same tree gives the same hash", () => {
  const d = project();
  assert.equal(computeTreeHash(d, DEFAULTS), computeTreeHash(d, DEFAULTS));
});

test("editing a tracked file changes the hash", () => {
  const d = project();
  const before = computeTreeHash(d, DEFAULTS);
  fs.appendFileSync(path.join(d, "pass.mjs"), "// edit\n");
  assert.notEqual(computeTreeHash(d, DEFAULTS), before);
});

test("a new untracked file changes the hash, and so does its content", () => {
  const d = project();
  const before = computeTreeHash(d, DEFAULTS);
  fs.writeFileSync(path.join(d, "new.txt"), "a");
  const withFile = computeTreeHash(d, DEFAULTS);
  assert.notEqual(withFile, before);
  fs.writeFileSync(path.join(d, "new.txt"), "b");
  assert.notEqual(computeTreeHash(d, DEFAULTS), withFile);
});

test("files inside the logs directory never change the hash", () => {
  const d = project();
  const before = computeTreeHash(d, DEFAULTS);
  fs.mkdirSync(path.join(d, ".agent-logs"));
  fs.writeFileSync(path.join(d, ".agent-logs", "run.log"), "noise");
  assert.equal(computeTreeHash(d, DEFAULTS), before);
});

test("a lock file is part of the hash", () => {
  const d = project();
  const before = computeTreeHash(d, DEFAULTS);
  fs.writeFileSync(path.join(d, "package-lock.json"), "{}");
  assert.notEqual(computeTreeHash(d, DEFAULTS), before);
});

test("a repository without commits can still be hashed", () => {
  const d = project({ git: false });
  execFileSync("git", ["init", "-q"], { cwd: d, stdio: "ignore" }); // a repository with no commit
  const before = computeTreeHash(d, DEFAULTS);
  fs.appendFileSync(path.join(d, "pass.mjs"), "// edit\n");
  assert.notEqual(computeTreeHash(d, DEFAULTS), before);
});

test("outside git the whole tree is hashed (and node_modules is skipped)", () => {
  const d = project({ git: false });
  const before = computeTreeHash(d, DEFAULTS);
  fs.mkdirSync(path.join(d, "node_modules"));
  fs.writeFileSync(path.join(d, "node_modules", "x.js"), "ignored");
  assert.equal(computeTreeHash(d, DEFAULTS), before);
  fs.appendFileSync(path.join(d, "pass.mjs"), "// edit\n");
  assert.notEqual(computeTreeHash(d, DEFAULTS), before);
});
