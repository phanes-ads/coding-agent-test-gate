import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeProject, cleanup, runCli } from "./helpers.mjs";
import { Redactor, readEnvFiles } from "../src/output.mjs";
import { dependencyChanges } from "../src/deps.mjs";

// What used to stand in the docs as a limit.
const dirs = [];
after(() => dirs.forEach(cleanup));
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
const put = (d, f, text) => (fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }), fs.writeFileSync(path.join(d, f), text));
const project = (files) => {
  const d = makeProject({ files });
  dirs.push(d);
  return d;
};
// built from parts so that secret scanners do not mistake this file for a leak
const RANDOM = "q8Zr2LxT" + "9vWm4KpAe7";
const HEX = "9f86d081884c7d65" + "9a2feaa0c55ad015";

describe("secrets", () => {
  test("a random value in a variable with a harmless name is hidden", () => {
    const r = new Redactor({ SERVICE_X: RANDOM, OTHER: HEX });
    assert.equal(r.line(`got ${RANDOM} and ${HEX}.`), "got [REDACTED:SERVICE_X] and [REDACTED:OTHER].");
  });

  test("ordinary values of ordinary variables stay readable", () => {
    const env = {
      GITHUB_SHA: "226918308cd2a6ff5e68631a32bf3625a65a0b08", BUCKET: "my-company-assets-2026", HOST: "db-primary-01.internal.example", HOME: "/home/runner/a1B2c3D4e5F6g7", TMP: "C:\\Users\\a1B2c3D4e5F6g7\\Temp",
      MODEL: "claude-haiku-4-5-20251001", RUN: "20261223101112", IMAGE: "registry.example.com/team/app:v1.2.3", UA: "npm/10.9.0 node/v24.13.0 win32 x64", PROJECT_ID: "a1b2c3d4e5f6g7h8i9", NAME: "visible-value-1", TZ: "Europe/Warsaw", PWD: "/work/a1B2c3D4e5F6g7h8",
    };
    const r = new Redactor(env);
    for (const v of Object.values(env)) assert.equal(r.line(`value ${v} end`), `value ${v} end`);
  });

  test("more names that mean a secret, and the password inside a connection string", () => {
    for (const name of ["DB_PASS", "DB_PWD", "SSH_PASSPHRASE", "SENTRY_DSN", "SLACK_WEBHOOK", "PASSWORD_SALT", "AZURE_CONNECTION_STRING", "GH_PAT", "SESSION_COOKIE"]) assert.ok(!new Redactor({ [name]: "blue-dolphin-jumps" }).line("x blue-dolphin-jumps y").includes("dolphin"), name);
    const r = new Redactor({ DATABASE_URL: "postgres://app:blue%2Fdolphin@db.example/shop" });
    for (const s of ["blue/dolphin", "blue%2Fdolphin"]) assert.ok(!r.line(`login with ${s} failed`).includes("dolphin"), s);
    assert.match(r.line("host db.example"), /db\.example/);
  });

  test("more shapes of known services", () => {
    const r = new Redactor({});
    const a = (n) => "aB3dE5gH7j".repeat(6).slice(0, n);
    for (const s of ["dop_v1_" + HEX + HEX, "shpat_" + HEX, "pypi-" + a(50), "GOCSPX-" + a(28), "ya29." + a(40), "123456789:AA" + a(33), "https://hooks.slack.com/services/T0AAAAAAA/B0AAAAAAA/" + a(24), "sbp_" + HEX + "01234567", "ntn_" + a(43), "lin_api_" + a(40), "dapi" + HEX, "AGE-SECRET-KEY-1" + "Q".repeat(58), "ASIA" + "ABCDEFGH12345678", "AccountKey=" + a(60) + "=="])
      assert.ok(!r.line(`x ${s} y`).includes(s.slice(-12)), s.slice(0, 10));
  });

  test("the env files above a subfolder, .envrc, .dev.vars and the token in .npmrc are known too", () => {
    const d = project({ ".env": `UP=${RANDOM}\n`, "apps/web/.envrc": "export A_TOKEN=from-the-envrc\n", "apps/web/.dev.vars": "B_TOKEN=from-dev-vars\n", "apps/web/.npmrc": "//registry.example/:_authToken=from-the-npmrc\nregistry=https://registry.example/\n" });
    const values = Object.values(readEnvFiles(path.join(d, "apps/web")));
    for (const v of [RANDOM, "from-the-envrc", "from-dev-vars", "from-the-npmrc"]) assert.ok(values.includes(v), v);
    const r = new Redactor(readEnvFiles(path.join(d, "apps/web")));
    assert.ok(!r.line("got from-the-npmrc").includes("npmrc"));
    // nothing above the repository is read
    const inner = path.join(d, "inner");
    fs.mkdirSync(inner);
    git(inner, "init", "-q");
    assert.deepEqual(readEnvFiles(inner), {});
  });

  test('"redact": "strict" hides every random-looking string, also one that nobody knows', () => {
    const strict = new Redactor({}, [], true);
    assert.equal(strict.line(`got ${RANDOM}xY z`), "got [REDACTED:random] z");
    assert.ok(new Redactor({}).line(`got ${RANDOM}xY z`).includes(RANDOM), "only when asked");
    for (const l of ["✖ parsesTheConfigurationFileWithDefaults2 (1.2ms)", `commit 226918308cd2a6ff5e68631a32bf3625a65a0b08`, "id 7b6f0a52-1c3e-4d5f-8a9b-0c1d2e3f4a5b", "at Object.<anonymous> (C:/projects/app2/src/components/Button3Primary.test.tsx:12:34)", "expected 1234567890123456789012 to be 5", "node_modules/@babel/plugin-transform-es2015-modules/index.js"]) assert.equal(strict.line(l), l);
    const d = project({ "test-gate.config.json": JSON.stringify({ redact: "strict" }), "leak.mjs": `console.log("FAIL ${RANDOM}xY"); process.exit(1)` });
    const r = runCli(d, ["node leak.mjs"]);
    assert.equal(r.status, 1);
    assert.ok(!r.stdout.includes(RANDOM));
    assert.equal(runCli(project({ "test-gate.config.json": `{"redact":"hard"}` }), ["node pass.mjs"]).status, 2);
  });
});

describe("the tools behind the tests", () => {
  const J = (o) => JSON.stringify(o, null, 2);
  const lock = (v, integrity, more = {}) => J({ lockfileVersion: 3, packages: { "": {}, "node_modules/vitest": { version: v, resolved: `https://registry.npmjs.org/vitest/-/vitest-${v}.tgz`, integrity }, ...more } });
  const diff = (before, after) => dependencyChanges(Object.keys({ ...before, ...after }), (f) => before[f] ?? null, (f) => after[f] ?? null);

  test("another version or source of a test tool is reported, an ordinary dependency is not", () => {
    const pkg = (dev, more = {}) => J({ scripts: { test: "vitest" }, dependencies: { lodash: "1" }, devDependencies: dev, ...more });
    assert.deepEqual(diff({ "package.json": pkg({ vitest: "^1.0.0" }) }, { "package.json": pkg({ vitest: "^1.0.0", prettier: "3" }) }), []);
    assert.match(diff({ "package.json": pkg({ vitest: "^1.0.0" }) }, { "package.json": pkg({ vitest: "file:./fake" }) }).join(), /package\.json: vitest was \^1\.0\.0, now file:\.\/fake/);
    assert.match(diff({ "package.json": pkg({ vitest: "1" }) }, { "package.json": pkg({ vitest: "1" }, { overrides: { chai: "npm:evil@1" } }) }).join(), /chai/);
    assert.match(diff({ "package-lock.json": lock("1.0.0", "sha512-a") }, { "package-lock.json": lock("1.1.0", "sha512-b") }).join(), /vitest was 1\.0\.0, now 1\.1\.0/);
  });

  test("the same version with other content is reported for every package", () => {
    const dep = (integrity) => ({ "node_modules/lodash": { version: "4.0.0", resolved: "https://registry.npmjs.org/l.tgz", integrity } });
    assert.match(diff({ "package-lock.json": lock("1.0.0", "sha512-a", dep("sha512-x")) }, { "package-lock.json": lock("1.0.0", "sha512-a", dep("sha512-y")) }).join(), /lodash 4\.0\.0 has other content/);
    // an old lock without a hash that gets one is not a swap
    assert.deepEqual(diff({ "package-lock.json": lock("1.0.0", undefined) }, { "package-lock.json": lock("1.0.0", "sha512-a") }), []);
  });

  test("Python, Rust, Go, pnpm and yarn", () => {
    const cases = [
      ["requirements-dev.txt", "pytest==8.0\nflask==3\n", "pytest @ file:///fake\nflask==3\n", "flask==4\npytest==8.0\n"],
      ["pyproject.toml", '[project]\ndependencies = ["flask"]\n[dependency-groups]\ndev = [\n  "pytest>=8",\n]\n', '[project]\ndependencies = ["flask"]\n[dependency-groups]\ndev = [\n  "pytest>=9",\n]\n', '[project]\ndependencies = ["flask", "httpx"]\n[dependency-groups]\ndev = [\n  "pytest>=8",\n]\n'],
      ["Cargo.lock", '[[package]]\nname = "rstest"\nversion = "0.1.0"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n', '[[package]]\nname = "rstest"\nversion = "0.2.0"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n', '[[package]]\nname = "rstest"\nversion = "0.1.0"\n\n[[package]]\nname = "serde"\nversion = "1.1.0"\n'],
      ["go.mod", "require github.com/stretchr/testify v1.9.0\nrequire github.com/a/b v1\n", "require github.com/stretchr/testify v1.9.0\nreplace github.com/stretchr/testify => ./fake\nrequire github.com/a/b v1\n", "require github.com/stretchr/testify v1.9.0\nrequire github.com/a/b v2\n"],
      ["pnpm-lock.yaml", "packages:\n\n  vitest@1.0.0:\n    resolution: {integrity: sha512-a}\n\n  lodash@4.0.0:\n    resolution: {integrity: sha512-b}\n", "packages:\n\n  vitest@1.0.0:\n    resolution: {integrity: sha512-z}\n\n  lodash@4.0.0:\n    resolution: {integrity: sha512-b}\n", "packages:\n\n  vitest@1.0.0:\n    resolution: {integrity: sha512-a}\n\n  lodash@4.1.0:\n    resolution: {integrity: sha512-c}\n"],
      ["yarn.lock", 'vitest@^1.0.0:\n  version "1.0.0"\n  resolved "https://r/v.tgz#a"\n\nlodash@^4:\n  version "4.0.0"\n', 'vitest@^1.0.0:\n  version "1.0.1"\n  resolved "https://r/v.tgz#b"\n\nlodash@^4:\n  version "4.0.0"\n', 'vitest@^1.0.0:\n  version "1.0.0"\n  resolved "https://r/v.tgz#a"\n\nlodash@^4:\n  version "4.0.1"\n'],
    ];
    for (const [file, before, swapped, harmless] of cases) {
      assert.equal(diff({ [file]: before }, { [file]: swapped }).length, 1, `${file}: ${diff({ [file]: before }, { [file]: swapped })}`);
      assert.deepEqual(diff({ [file]: before }, { [file]: harmless }), [], file);
    }
  });

  test("where packages come from: registries, patches and install hooks", () => {
    for (const f of [".npmrc", "web/.yarnrc.yml", ".pnpmfile.cjs", "patches/vitest+1.0.0.patch", "pip.conf"]) {
      assert.match(diff({}, { [f]: "x" }).join(), /where packages come from/, f);
      assert.equal(diff({ [f]: "a" }, { [f]: "b" }).length, 1, f);
    }
    // Cargo keeps compiler flags in the same file; those are no source (ripgrep changed them twice)
    const flags = '[target.x86_64-pc-windows-msvc]\nrustflags = ["-C", "target-feature=+crt-static"]\n';
    assert.deepEqual(diff({}, { ".cargo/config.toml": flags }), []);
    for (const more of ['[source.crates-io]\nreplace-with = "x"\n', '[patch.crates-io]\nrstest = { path = "x" }\n', '[target.x]\nrunner = "true"\n']) assert.equal(diff({ ".cargo/config.toml": flags }, { ".cargo/config.toml": flags + more }).length, 1, more);
    assert.deepEqual(diff({ "src/patches.js": "a" }, { "src/patches.js": "b" }), []);
    // unreadable is not silent
    assert.match(diff({ "package.json": "{}" }, { "package.json": "{oops" }).join(), /package\.json/);
  });

  test("ci: a swapped test tool is a finding that a person can accept", () => {
    const pkg = (v) => J({ type: "module", scripts: { test: "node pass.mjs" }, devDependencies: { vitest: v } });
    const d = project({ "package.json": pkg("1.0.0"), "test-gate.config.json": J({ checks: { unit: { cmd: "npm test" } } }), ".gitignore": ".agent-logs/\n" });
    git(d, "branch", "base");
    put(d, "package.json", pkg("file:./fake"));
    git(d, "commit", "-qam", "x");
    const r = runCli(d, ["ci", "--base=base"]);
    assert.equal(r.status, 1);
    assert.match(r.json.problems.join(), /vitest was 1\.0\.0, now file:\.\/fake/);
    assert.equal(runCli(d, ["ci", "--base=base", "--allow-test-changes"]).status, 0);
  });
});

describe("a shallow clone", () => {
  const origin = () => {
    const d = project({ "test-gate.config.json": `{"checks":{"unit":{"cmd":"node pass.mjs"}}}`, ".gitignore": ".agent-logs/\n" });
    git(d, "branch", "-M", "main");
    git(d, "checkout", "-q", "-b", "work");
    for (const n of [1, 2, 3]) (put(d, `f${n}.txt`, "x"), git(d, "add", "-A"), git(d, "commit", "-qm", `c${n}`));
    return d;
  };
  const clone = (from) => {
    const to = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-shallow-"));
    dirs.push(to);
    git(to, "clone", "-q", "--depth=1", "--branch=work", pathToFileURL(from).href, ".");
    return to;
  };

  test("the missing history is fetched, and the verdict is the one of a full clone", () => {
    const from = origin();
    for (const base of ["origin/main", "refs/remotes/origin/main", "main", git(from, "rev-parse", "main")]) {
      const d = clone(from);
      const r = runCli(d, ["ci", `--base=${base}`]);
      assert.equal(r.status, 0, `${base}: ${r.stderr}`);
      assert.equal(r.json.base, git(from, "rev-parse", "main"));
    }
  });

  test("without the remote it stays an error, never a pass", () => {
    const d = clone(origin());
    git(d, "remote", "set-url", "origin", pathToFileURL(path.join(d, "gone")).href);
    const r = runCli(d, ["ci", "--base=origin/main"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /history could not be fetched/);
    assert.equal(runCli(clone(origin()), ["ci", "--base=origin/no-such-branch"]).status, 2);
  });
});
