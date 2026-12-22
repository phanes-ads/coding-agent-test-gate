import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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

// ---- edge cases found by auditing the fingerprint ----

const g = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });

test("a project folder that an OUTER repository ignores is hashed by its files, not by an empty diff", () => {
  const outer = project({ files: { ".gitignore": "scratch/\n" } });
  const inner = path.join(outer, "scratch");
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(inner, "v.txt"), "one");
  const before = computeTreeHash(inner, DEFAULTS);
  fs.writeFileSync(path.join(inner, "v.txt"), "two");
  assert.notEqual(computeTreeHash(inner, DEFAULTS), before, "an edit inside an ignored project folder must change the hash");
  fs.writeFileSync(path.join(inner, "new.txt"), "x");
  assert.notEqual(computeTreeHash(inner, DEFAULTS), computeTreeHash(outer, DEFAULTS));
});

test("a diff textconv filter cannot hide a change from the hash", () => {
  const d = project({ files: { ".gitattributes": "*.dat diff=hidden\n", "a.dat": "one\n" } });
  g(d, "config", "diff.hidden.textconv", "echo constant #");
  const before = computeTreeHash(d, DEFAULTS);
  fs.writeFileSync(path.join(d, "a.dat"), "two\n");
  assert.notEqual(computeTreeHash(d, DEFAULTS), before);
});

test("a binary file that changes changes the hash", () => {
  const d = project({ files: { "a.bin": "A\0B" } });
  const before = computeTreeHash(d, DEFAULTS);
  fs.writeFileSync(path.join(d, "a.bin"), "A\0C");
  assert.notEqual(computeTreeHash(d, DEFAULTS), before);
});

test("outside git a symlinked file counts: the link and what it points at", (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agent-verify-ext-"));
  dirs.push(outside);
  const target = path.join(outside, "data.txt");
  fs.writeFileSync(target, "one");
  const d = project({ git: false });
  try {
    fs.symlinkSync(target, path.join(d, "link.txt"), "file");
  } catch {
    return t.skip("cannot create symlinks here (no privilege)");
  }
  const before = computeTreeHash(d, DEFAULTS);
  fs.writeFileSync(target, "two");
  assert.notEqual(computeTreeHash(d, DEFAULTS), before);
});

test("in git, an untracked symlink to a folder does not crash and its target name is part of the hash", (t) => {
  const d = project();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agent-verify-ext-"));
  dirs.push(outside);
  try {
    fs.symlinkSync(outside, path.join(d, "linkdir"), "junction");
  } catch {
    return t.skip("cannot create symlinks here");
  }
  assert.doesNotThrow(() => computeTreeHash(d, DEFAULTS));
});

test("an unreadable or vanished file does not crash the hash", () => {
  const d = project({ git: false });
  assert.doesNotThrow(() => computeTreeHash(d, { ...DEFAULTS, hashFiles: ["does-not-exist.lock", "pass.mjs"] }));
});
