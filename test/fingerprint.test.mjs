import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { computeTreeHash } from "../src/hash.mjs";
import { DEFAULTS } from "../src/config.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

// Changes that git does not show in `git diff`, and still decide whether the tests pass.
const dirs = [];
const project = (opts) => {
  const d = makeProject(opts);
  dirs.push(d);
  return d;
};
after(() => dirs.forEach(cleanup));
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...a], { cwd, stdio: "ignore" });
const hash = (d, extra = {}) => computeTreeHash(d, { ...DEFAULTS, ...extra });
const put = (d, f, text) => {
  fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
  fs.writeFileSync(path.join(d, f), text);
};
/** the hash is stable, and changes when `change` runs */
function sees(d, change, extra) {
  const before = hash(d, extra);
  assert.equal(hash(d, extra), before, "stable without a change");
  change();
  assert.notEqual(hash(d, extra), before);
}

test("an edit inside a submodule changes the hash, twice in a row, and so does a new file in it", () => {
  const lib = project();
  const d = project();
  git(d, "submodule", "add", "-q", lib, "lib");
  git(d, "commit", "-q", "-m", "sub");
  sees(d, () => put(d, "lib/pass.mjs", "// one\n"));
  sees(d, () => put(d, "lib/pass.mjs", "// two\n"));
  sees(d, () => put(d, "lib/new.txt", "x"));
  sees(d, () => put(d, "lib/new.txt", "y"));
});

test("an edit inside an untracked nested repository changes the hash", () => {
  const d = project();
  put(d, "vendor/a.txt", "one");
  git(path.join(d, "vendor"), "init", "-q");
  sees(d, () => put(d, "vendor/a.txt", "two"));
  git(path.join(d, "vendor"), "add", "-A");
  git(path.join(d, "vendor"), "commit", "-q", "-m", "x");
  sees(d, () => put(d, "vendor/a.txt", "three"));
});

for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
  test(`git update-index ${flag} cannot hide an edit`, () => {
    const d = project();
    git(d, "update-index", flag, "pass.mjs");
    sees(d, () => put(d, "pass.mjs", "// hidden\n"));
  });
}

test("an ignored .env file is part of the hash", () => {
  const d = project({ files: { ".gitignore": ".env*\n", ".env": "A=1" } });
  sees(d, () => put(d, ".env", "A=2"));
  sees(d, () => put(d, ".env.test", "B=1"));
});

test("hashFiles takes folders: ignored build output can be made to count", () => {
  const d = project({ files: { ".gitignore": "dist/\n", "dist/a/b.js": "1" } });
  const before = hash(d);
  put(d, "dist/a/b.js", "2");
  assert.equal(hash(d), before, "ignored by default");
  sees(d, () => put(d, "dist/a/b.js", "3"), { hashFiles: ["dist"] });
  sees(d, () => put(d, "dist/new.js", "3"), { hashFiles: ["dist/"] });
});

test("hashEnv: a named environment variable is part of the hash, its value is never stored", () => {
  const d = project({ files: { "agent-verify.config.json": JSON.stringify({ hashEnv: ["AV_TEST_DB"], checks: { u: { cmd: "node pass.mjs" } } }) } });
  process.env.AV_TEST_DB = "db-value-one";
  try {
    assert.equal(runCli(d, ["u"]).json.ok, true);
    assert.equal(runCli(d, ["u"]).json.cached, true);
    process.env.AV_TEST_DB = "db-value-two";
    assert.equal(runCli(d, ["--status", "u"]).status, 1);
    assert.equal(runCli(d, ["u"]).json.cached, false);
    assert.ok(!fs.readFileSync(path.join(d, ".agent-logs", "last.json"), "utf8").includes("db-value"));
  } finally {
    delete process.env.AV_TEST_DB;
  }
});

test("GIT_DIR and friends in the environment do not redirect the hash to another repository", () => {
  const d = project();
  const other = project();
  const before = hash(d);
  process.env.GIT_DIR = path.join(other, ".git");
  process.env.GIT_WORK_TREE = other;
  try {
    assert.equal(hash(d), before);
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
  }
});

test("a PASS is not proof when the tree changed while the check was running, even after the change is reverted", () => {
  const script = `import fs from "node:fs"; fs.writeFileSync("lib.txt", "edited during the run"); console.log("OK  a");`;
  const d = project({ files: { "during.mjs": script, "lib.txt": "original" } });
  const r = runCli(d, ["node during.mjs"]);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.treeChanged, true);
  put(d, "lib.txt", "original");
  const s = runCli(d, ["--status", "node during.mjs"]);
  assert.equal(s.status, 1);
  assert.match(s.json.reason, /while the check was running/);
});

test("an ordinary run does not report a changed tree", () => {
  const d = project();
  assert.equal(runCli(d, ["node pass.mjs"]).json.treeChanged, undefined);
});

test("staging and committing the same content keep the hash; a PASS survives the commit", () => {
  const d = project();
  put(d, "pass.mjs", `console.log("OK  a");\n`);
  put(d, "new.txt", "new\n");
  const before = hash(d);
  assert.equal(runCli(d, ["node pass.mjs"]).json.ok, true);
  git(d, "add", "-A");
  assert.equal(hash(d), before);
  git(d, "commit", "-q", "-m", "work");
  assert.equal(hash(d), before);
  assert.equal(runCli(d, ["--status", "node pass.mjs"]).status, 0);
});

test("deleting, renaming and (on POSIX) chmod change the hash", () => {
  const d = project();
  sees(d, () => fs.rmSync(path.join(d, "hang.mjs")));
  sees(d, () => fs.renameSync(path.join(d, "pass.mjs"), path.join(d, "pass2.mjs")));
  if (process.platform !== "win32") sees(d, () => fs.chmodSync(path.join(d, "fail.mjs"), 0o755));
});

test("file names with spaces, quotes and non-ASCII letters are hashed", () => {
  const d = project({ files: { "zażółć gęślą.txt": "a", "it's.txt": "a" } });
  sees(d, () => put(d, "zażółć gęślą.txt", "b"));
  sees(d, () => put(d, "it's.txt", "b"));
  sees(d, () => put(d, "nowy plik ü.txt", "b"));
});

test("a project in a subfolder: a commit next to it counts", () => {
  const d = project({ files: { "app/a.txt": "a", "shared/b.txt": "b" } });
  sees(path.join(d, "app"), () => {
    put(d, "shared/b.txt", "c");
    git(d, "add", "-A");
    git(d, "commit", "-q", "-m", "shared");
  });
});
