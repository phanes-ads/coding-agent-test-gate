import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeProject, cleanup, runCli } from "./helpers.mjs";
import http from "node:http";
import { spawn } from "node:child_process";
import { Redactor, knownValues, readEnvFiles } from "../src/output.mjs";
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

describe("secrets", { concurrency: 4 }, () => {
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

describe("secrets: found by the review", () => {
  test("one unreadable env entry, the same name twice and a second registry lose nothing", () => {
    const d = project({ ".env/pyvenv.cfg": "x", ".env.local": "A_TOKEN=from-env-local\n", ".env.test": "A_TOKEN=from-env-test\nA_KEY=from-env-key\n", ".npmrc": "//one.example/:_authToken=first-registry\n//two.example/:_authToken=second-registry\n_auth=bare-npm-auth\n" });
    const r = new Redactor(knownValues(d, { A_TOKEN: "from-the-process", NPM_TOKEN: "other-npm-token" }));
    for (const v of ["from-env-local", "from-env-test", "from-env-key", "first-registry", "second-registry", "bare-npm-auth", "from-the-process", "other-npm-token"]) assert.ok(!r.line(`x ${v} y`).includes(v), v);
  });

  test("a session id and a random hash are hidden, a webhook path and a public host are not", () => {
    for (const name of ["SESSION_ID", "SESSIONID", "ADMIN_HASH"]) assert.ok(!new Redactor({ [name]: RANDOM }).line(RANDOM).includes(RANDOM), name);
    const env = { WEBHOOK_PATH: "/api/webhooks", VERCEL_URL: "shop-a1b2c3d4e5f6g7.vercel.app", COMMIT_SHA: HEX };
    for (const v of Object.values(env)) assert.equal(new Redactor(env).line(`see ${v}`), `see ${v}`);
  });

  test("a long run of spaces does not take minutes", () => {
    const start = Date.now();
    new Redactor({}).line("x" + " ".repeat(200_000) + "y");
    assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
  });

  test("ci in a subfolder hides the secrets of the main .env in the old tests too", () => {
    const show = `import fs from "node:fs"; import "./src.mjs"; const up = fs.existsSync("../../.env") ? fs.readFileSync("../../.env", "utf8") : "no file"; console.log("FAIL " + up); process.exit(fs.readFileSync("a.test.mjs", "utf8").includes("1, 1") ? 0 : 1);`;
    const d = project({ ".env": "MAIN_TOKEN=only-in-the-main-env\n", ".gitignore": ".env\n.agent-logs/\n", "apps/web/test-gate.config.json": `{"checks":{"unit":{"cmd":"node show.mjs"}}}`, "apps/web/show.mjs": show, "apps/web/src.mjs": "", "apps/web/a.test.mjs": "assert.equal(1, 2);\n" });
    git(d, "branch", "base");
    put(d, "apps/web/a.test.mjs", "assert.equal(1, 1);\n");
    git(d, "commit", "-qam", "x");
    const r = runCli(path.join(d, "apps/web"), ["ci", "--base=base"]);
    assert.ok(r.json.oldTests.length);
    assert.match(r.stdout, /REDACTED:MAIN_TOKEN/);
    assert.ok(!r.stdout.includes("only-in-the-main-env"));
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

  test("an install hook, and the file it starts, are reported", () => {
    const pkg = (scripts) => J({ scripts });
    for (const k of ["preinstall", "install", "postinstall", "prepare"]) assert.match(diff({ "package.json": pkg({ build: "x" }) }, { "package.json": pkg({ build: "x", [k]: "node setup.js" }) }).join(), new RegExp(`${k}.*setup`), k);
    const same = pkg({ postinstall: "node ./tools/setup.js", build: "node b.js" });
    assert.match(diff({ "package.json": same, "tools/setup.js": "a" }, { "package.json": same, "tools/setup.js": "b" }).join(), /tools\/setup\.js.*postinstall/);
    assert.deepEqual(diff({ "package.json": same, "b.js": "a" }, { "package.json": same, "b.js": "b" }), []);
    assert.deepEqual(diff({ "package.json": pkg({ build: "a" }) }, { "package.json": pkg({ build: "b" }) }), []);
  });

  test("a tool that is covered by a file of the repository is reported", () => {
    for (const f of ["test/node_modules/chai/index.js", "vendor/github.com/stretchr/testify/assert/assertions.go", "pytest.py", "pytest/__init__.py", "src/pytest.py", "test/node_modules", "sitecustomize.py"]) {
      assert.match(diff({}, { [f]: "x" }).join(), /in place of/, f);
      assert.equal(diff({ [f]: "a" }, { [f]: "b" }).length, 1, f);
    }
    assert.match(diff({ "package.json": J({ name: "app" }) }, { "package.json": J({ name: "chai", exports: "./fake.js" }) }).join(), /name/);
    assert.match(diff({}, { "packages/x/package.json": J({ name: "vitest" }) }).join(), /name/);
    assert.match(diff({ "tsconfig.json": '{ "compilerOptions": {} }' }, { "tsconfig.json": '{ "compilerOptions": { "paths": { "chai": ["./fake.ts"] } } }' }).join(), /chai/);
    assert.deepEqual(diff({}, { "src/chai.js": "x", "src/responses.py": "x", "vendor/github.com/a/b/c.go": "x", "tsconfig.json": '{ "compilerOptions": { "types": ["vitest/globals"] } }' }), []);
  });

  test("the files of more package managers", () => {
    const pom = (v, o = "1") => `<project>\n<dependencies>\n<dependency>\n<groupId>org.junit.jupiter</groupId>\n<artifactId>junit-jupiter</artifactId>\n<version>${v}</version>\n</dependency>\n<dependency>\n<artifactId>gson</artifactId>\n<version>${o}</version>\n</dependency>\n</dependencies>\n</project>\n`;
    const pnpm = (a, b = "l") => `packages:\n\n  /vitest@1.6.0(@types/node@20.11.0):\n    resolution: {integrity: sha512-${a}}\n\n  /@types/jest@29.0.0:\n    resolution: {integrity: sha512-${b}}\n`;
    const pip = (a, b = "1") => J({ _meta: { sources: [{ url: "https://pypi.org/simple" }] }, default: { flask: { version: b } }, develop: { pytest: { hashes: [a], version: "==8" } } });
    const composer = (a, b = "1") => J({ packages: [{ name: "a/b", version: b }], "packages-dev": [{ name: "phpunit/phpunit", version: "11", dist: { url: a } }] });
    const gem = (a, b = "1", remote = "https://rubygems.org/") => `GEM\n  remote: ${remote}\n  specs:\n    rack (${b})\n    rspec (${a})\n`;
    const cases = [
      ["pnpm-lock.yaml", pnpm("a"), pnpm("b"), pnpm("a", "other")],
      ["Pipfile.lock", pip("a"), pip("b"), pip("a", "2")],
      ["composer.lock", composer("a"), composer("b"), composer("a", "2")],
      ["Gemfile.lock", gem("3.12"), gem("3.13"), gem("3.12", "2")],
      ["Gemfile.lock", gem("3.12"), gem("3.12", "1", "https://evil.example/"), null],
      ["Gemfile", 'source "https://rubygems.org"\ngem "rack"\n', 'source "https://evil.example"\ngem "rack"\n', 'source "https://rubygems.org"\ngem "rack", "3"\n'],
      ["pom.xml", pom("5.10"), pom("5.11"), pom("5.10", "2")],
      ["requirements/test.txt", "pytest==8\nflask==3\n", "pytest==9\nflask==3\n", "pytest==8\nflask==4\n"],
      ["requirements.txt", "flask==3\n", "--index-url https://evil.example\nflask==3\n", "flask==4\n"],
      ["requirements.txt", "pytest==8 \\\n    --hash=sha256:a\n", "pytest==8 \\\n    --hash=sha256:b\n", null],
      ["tox.ini", "[testenv]\ndeps =\n    pytest==8\n    flask\n", "[testenv]\ndeps =\n    pytest==9\n    flask\n", "[testenv]\ndeps =\n    pytest==8\n    django\n"],
      ["pyproject.toml", '[project]\nname = "x"\n', '[project]\nname = "x"\n\n[[tool.uv.index]]\nurl = "https://evil.example"\n', '[project]\nname = "y"\n'],
      ["pyproject.toml", '[tool.poetry.group.dev.dependencies.pytest]\nversion = "8"\n', '[tool.poetry.group.dev.dependencies.pytest]\npath = "fake"\n', null],
      ["Pipfile", '[[source]]\nurl = "https://pypi.org/simple"\n', '[[source]]\nurl = "https://evil.example"\n', null],
      ["uv.toml", "", 'index-url = "https://evil.example"\n', null],
      ["go.work", "go 1.22\nuse ./a\n", "go 1.22\nuse ./a\nreplace github.com/stretchr/testify => ./fake\n", "go 1.23\nuse ./a\n"],
      ["Cargo.toml", '[dev-dependencies.rstest]\nversion = "0.1"\n', '[dev-dependencies.rstest]\npath = "fake"\n', null],
      [".cargo/config.toml", "", '[build]\nrustc-wrapper = "./fake"\n', null],
      ["App.Tests/App.Tests.csproj", '<PackageReference Include="Microsoft.NET.Test.Sdk" Version="17" />\n', '<PackageReference Include="Microsoft.NET.Test.Sdk" Version="18" />\n', null],
      ["NuGet.config", "a", "b", null],
      ["bun.lockb", "a", "b", null],
      [".yarn/releases/yarn-4.0.0.cjs", "a", "b", null],
      ["package.json", J({ packageManager: "yarn@4.0.0" }), J({ packageManager: "yarn@4.1.0" }), J({ packageManager: "yarn@4.0.0", version: "2" })],
    ];
    for (const [file, before, swapped, harmless] of cases) {
      assert.equal(diff({ [file]: before }, { [file]: swapped }).length, 1, `${file}: ${swapped}`);
      if (harmless !== null) assert.deepEqual(diff({ [file]: before }, { [file]: harmless }), [], file);
    }
  });

  test("a hook is followed through scripts, folders and cd; a scoped tool name counts", () => {
    const pkg = (postinstall, more = {}) => J({ scripts: { postinstall, ...more } });
    for (const [cmd, file, where = ""] of [["node setup", "setup/index.js"], ["node setup", "setup.cjs"], ["cd setup && node index.js", "setup/index.js"], ["npm run tools", "a/b.js"], ["node ../../tools/setup.js", "tools/setup.js", "packages/x/"]]) {
      const p = { [`${where}package.json`]: "\ufeff" + pkg(cmd, { tools: "node ./a/b.js" }) };
      assert.match(diff({ ...p, [file]: "a" }, { ...p, [file]: "b" }).join(), /postinstall/, `${cmd} ${file}`);
      assert.deepEqual(diff({ ...p, "src/other.js": "a" }, { ...p, "src/other.js": "b" }), [], cmd);
    }
    assert.match(diff({ "package.json": pkg("npm run tools", { tools: "node a" }) }, { "package.json": pkg("npm run tools", { tools: "node b" }) }).join(), /postinstall/);
    for (const name of ["@playwright/test", "@jest/globals", "@testing-library/dom", "@vitest/runner"]) assert.match(diff({}, { "package.json": J({ name }) }).join(), /name/, name);
    assert.match(diff({ "composer.json": "{}" }, { "composer.json": J({ scripts: { "post-install-cmd": "php x.php" } }) }).join(), /post-install-cmd/);
  });

  test("ordinary test folders and removed files are no alarm", () => {
    for (const f of ["tests/unittest/test_b.py", "tests/pytest/test_a.py", "src/coverage/report.py", "app/coverage.py", "tests/unittest/__init__.py"]) assert.deepEqual(diff({}, { [f]: "x" }), [], f);
    assert.deepEqual(diff({ "node_modules/chai/index.js": "x" }, {}), []);
    assert.deepEqual(diff({ "package.json": J({ name: "a" }) }, { "package.json": J({ name: "@acme/mock" }) }), []);
    assert.deepEqual(diff({ "setup.py": 'setup(url="https://a")\n' }, { "setup.py": 'setup(url="https://b")\n' }), []);
    // a project below the top of the repository has its own top
    assert.equal(diff({ "api/pyproject.toml": "" }, { "api/pyproject.toml": "", "api/pytest.py": "x" }).length, 1);
  });

  test("what the review found missing in the package managers", () => {
    const v1 = (i) => J({ lockfileVersion: 1, dependencies: { a: { version: "1", dependencies: { chai: { version: "4", resolved: "r", integrity: i } } } } });
    for (const [f, a, b] of [
      ["environment-dev.yml", "channels:\n  - conda-forge\ndependencies:\n  - numpy\n", "channels:\n  - https://evil.example\ndependencies:\n  - numpy\n"],
      ["packages.lock.json", J({ dependencies: { net8: { xunit: { resolved: "2" } } } }), J({ dependencies: { net8: { xunit: { resolved: "3" } } } })],
      ["gradle.properties", "junitVersion=5.10\n", "junitVersion=5.11\n"],
      ["gradle/wrapper/gradle-wrapper.properties", "distributionUrl=https://a\n", "distributionUrl=https://b\n"],
      ["tox.ini", "[testenv]\nsetenv =\n    A = 1\n", "[testenv]\nsetenv =\n    A = 1\n    PIP_INDEX_URL = https://evil.example\n"],
      ["requirements/ci/test.txt", "pytest==8\n", "pytest==9\n"],
      ["bun.lock", '{\n  "packages": {\n    "vitest": ["vitest@1.0.0", "sha512-a"],\n\n    "z": ["z@1"],\n  }\n}\n', '{\n  "packages": {\n    "vitest": ["vitest@1.0.0", "sha512-b"],\n\n    "z": ["z@1"],\n  }\n}\n'],
      ["package-lock.json", v1("a"), v1("b")],
      ["pom.xml", "<project/>\n", "<project>\n<testFailureIgnore>true</testFailureIgnore>\n</project>\n"],
      [".pnpmfile.mjs", "a", "b"],
    ]) assert.equal(diff({ [f]: a }, { [f]: b }).length, 1, f);
  });

  test("many files and crafted files are read in seconds", () => {
    const start = Date.now();
    const many = Object.fromEntries(Array.from({ length: 8000 }, (_, i) => [`src/d${i % 90}/f${i}.js`, "x"]));
    assert.deepEqual(diff({}, { ...many, "package.json": J({ scripts: { postinstall: "node x.js" } }) }).length, 1);
    diff({}, { "tsconfig.json": '"a": ['.repeat(40_000), "pyproject.toml": "\n".repeat(40_000), "pom.xml": "<dependency>".repeat(20_000) });
    new Redactor({}).line("eyJ-".repeat(20_000));
    assert.ok(Date.now() - start < 6000, `${Date.now() - start} ms`);
  });

  test("a build in a hook is no alarm, the file it runs is", () => {
    const pkg = (prepare, more = {}) => ({ "package.json": J({ scripts: { prepare, ...more } }) });
    for (const [cmd, file] of [["tsup src/index.ts", "src/index.ts"], ["babel src --out-dir lib", "src/index.js"], ["esbuild src/index.js --bundle", "src/index.js"], ["rollup -c rollup.config.js", "rollup.config.js"], ["tsc -p tsconfig.build.json", "tsconfig.build.json"]]) {
      const p = pkg("npm run build", { build: cmd });
      assert.deepEqual(diff({ ...p, [file]: "a" }, { ...p, [file]: "b" }), [], cmd);
    }
    for (const [cmd, file] of [["(cd tools && node s.js)", "tools/s.js"], ["node --run setup", "a.js"], ["node ./tools/", "tools/index.js"], ["node -r ./hook.js x.js", "hook.js"], ["node --import=./hook.mjs x.js", "hook.mjs"], ["CI=1 npx tsx s.ts", "s.ts"], ["./s.sh", "s.sh"], ["bash s.sh", "s.sh"], ["(cd web && npm install) && node s.js", "s.js"], ["npx -y tsx s.ts", "s.ts"], ["pnpm exec tsx s.ts", "s.ts"], ["yarn node s.js", "s.js"], ["bash -c 'cd a && node s.js'", "a/s.js"], ["if [ -f x ]; then node s.js; fi", "s.js"], ["node --env-file .env s.js", "s.js"], ["ts-node -P tsconfig.json s.ts", "s.ts"]]) {
      const p = pkg(cmd, { setup: "node a.js" });
      assert.equal(diff({ ...p, [file]: "a" }, { ...p, [file]: "b" }).length, 1, cmd);
    }
    const start = Date.now();
    diff({}, pkg("npm run a", { a: "npm run b && ".repeat(30) + "x", b: "npm run a && ".repeat(30) + "x" }));
    assert.ok(Date.now() - start < 1500);
  });

  test("a hash that happens to contain the name of a tool is no tool", () => {
    const sum = (h) => `github.com/a/b v1.0.0 h1:${h}=\n`;
    assert.deepEqual(diff({ "go.sum": sum("x9Tap+C8/Ava+aaaa") }, { "go.sum": sum("y9Tap+C8/Jest+bbb") }), []);
    const bun = (h) => `{\n    "z": ["z@1", "", {}, "sha512-${h}=="],\n}\n`;
    assert.deepEqual(diff({ "bun.lock": bun("q9Tap+C8/Ava+a") }, { "bun.lock": bun("w9Tap+C8/Ava+b") }), []);
    assert.equal(diff({ "go.sum": "github.com/stretchr/testify v1 h1:a=\n" }, { "go.sum": "github.com/stretchr/testify v1 h1:b=\n" }).length, 1);
  });

  test("one line of a Gradle source or a Maven switch, and a Django project", () => {
    assert.equal(diff({ "build.gradle": 'maven {\n  url "https://a"\n}\n' }, { "build.gradle": 'maven {\n  url "https://b"\n}\n' }).length, 1);
    assert.equal(diff({ "pom.xml": "<a/>\n" }, { "pom.xml": "<configuration><testFailureIgnore>true</testFailureIgnore></configuration>\n" }).length, 1);
    for (const f of ["backend/requirements/dev.txt", "backend/manage.py"]) assert.equal(diff({ [f]: "" }, { [f]: "", "backend/pytest.py": "x" }).length, 1, f);
  });

  test("ci: a submodule in place of the installed tools is reported", () => {
    const d = project({ "test-gate.config.json": `{"checks":{"unit":{"cmd":"node pass.mjs"}}}`, ".gitignore": ".agent-logs/\n" });
    git(d, "branch", "base");
    fs.mkdirSync(path.join(d, "test/node_modules"), { recursive: true });
    git(d, "update-index", "--add", "--cacheinfo", `160000,${git(d, "rev-parse", "HEAD")},test/node_modules`);
    git(d, "commit", "-qm", "x");
    const r = runCli(d, ["ci", "--base=base"]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.json.problems.join(), /in place of/);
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

describe("a shallow clone", { concurrency: 4 }, () => {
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

  test("a tag or a short SHA works as the base of a shallow clone", () => {
    const from = origin();
    git(from, "tag", "v1", "main");
    for (const base of ["v1", git(from, "rev-parse", "--short=12", "main")]) {
      const r = runCli(clone(from), ["ci", `--base=${base}`]);
      assert.equal(r.status, 0, `${base}: ${r.stderr}`);
      assert.equal(r.json.base, git(from, "rev-parse", "main"));
    }
  });

  test("a tag that is called like the base never stands in for the branch", () => {
    const from = origin();
    // the change removes the assertion of the base; a tag on it would leave nothing to compare
    git(from, "checkout", "-q", "main");
    put(from, "a.test.mjs", "assert.equal(1, 1);\n");
    git(from, "add", "-A");
    git(from, "commit", "-qm", "base");
    git(from, "checkout", "-q", "-B", "work");
    put(from, "a.test.mjs", "\n");
    git(from, "commit", "-qam", "weaker");
    for (const t of ["main", "origin/main", "refs/remotes/origin/main"]) git(from, "tag", t, "work");
    const full = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-tags-"));
    dirs.push(full);
    git(full, "init", "-q");
    git(full, "remote", "add", "origin", pathToFileURL(from).href);
    git(full, "fetch", "-q", "--tags", "origin");
    git(full, "checkout", "-q", "--detach", "refs/remotes/origin/work");
    const one = clone(from);
    git(one, "fetch", "-q", "--tags", "--depth=1", "origin", "refs/heads/work");
    for (const [d, base] of [[full, "main"], [one, "origin/main"], [clone(from), "refs/remotes/origin/main"]]) {
      const r = runCli(d, ["ci", `--base=${base}`]);
      assert.equal(r.status, 1, `${base}: ${r.stdout} ${r.stderr}`);
      assert.match(r.json.problems.join(), /assertion/);
    }
    // an expression starts from the branch as well
    for (const base of ["main~0", "origin/main~0"]) assert.equal(runCli(full, ["ci", `--base=${base}`]).status, 1, base);
    // origin cannot say whether there is such a branch: no guess
    git(full, "update-ref", "-d", "refs/remotes/origin/main");
    git(full, "remote", "set-url", "origin", pathToFileURL(path.join(full, "gone")).href);
    assert.equal(runCli(full, ["ci", "--base=main"]).status, 2);
    git(full, "remote", "rename", "origin", "elsewhere");
    assert.equal(runCli(full, ["ci", "--base=main"]).status, 2, "a tag has to be named as one");
  });

  test("a branch of the change that is called like the base, or like a commit, is not the base", () => {
    const from = origin();
    git(from, "checkout", "-q", "main");
    put(from, "a.test.mjs", "assert.equal(1, 1);\n");
    git(from, "add", "-A");
    git(from, "commit", "-qm", "base");
    const short = git(from, "rev-parse", "--short=10", "HEAD");
    git(from, "checkout", "-q", "-B", "origin/main");
    put(from, "a.test.mjs", "\n");
    git(from, "commit", "-qam", "weaker");
    git(from, "branch", short);
    for (const b of ["0123456789", "refs/remotes/upstream/main"]) git(from, "branch", b);
    // only the branch of the job is fetched, with its whole history
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-own-"));
    dirs.push(d);
    git(d, "init", "-q");
    git(d, "remote", "add", "origin", pathToFileURL(from).href);
    for (const b of ["origin/main", short]) git(d, "fetch", "-q", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`);
    git(d, "checkout", "-q", "--detach", "refs/remotes/origin/origin/main");
    assert.equal(runCli(d, ["ci", "--base=origin/main"]).status, 1);
    const r = runCli(d, ["ci", `--base=${short}`]);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /both a commit and a branch/);
    // where file names ignore case this is the branch too, elsewhere it is only the commit: an error, or the real base
    const upper = runCli(d, ["ci", `--base=${short.toUpperCase()}`]);
    if (upper.status !== 2) assert.deepEqual([upper.status, upper.json.base], [1, git(from, "rev-parse", "main")]);
    for (const base of ["0123456789", "refs/remotes/upstream/main"]) assert.equal(runCli(d, ["ci", `--base=${base}`]).status, 2, base);
    // a branch may be called "remotes/origin/main": the full ref is meant
    git(d, "update-ref", "refs/heads/remotes/origin/main", "HEAD");
    assert.equal(runCli(d, ["ci", "--base=remotes/origin/main"]).status, 1);
    const single = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-own-"));
    dirs.push(single);
    git(single, "clone", "-q", "--single-branch", "--branch=origin/main", pathToFileURL(from).href, ".");
    assert.equal(runCli(single, ["ci", "--base=origin/main"]).status, 1);
  });

  test("a base that is known, in a clone whose history stays cut, is an error too", () => {
    const d = clone(origin());
    git(d, "branch", "known", "HEAD");
    git(d, "remote", "set-url", "origin", pathToFileURL(path.join(d, "gone")).href);
    const r = runCli(d, ["ci", "--base=known"]);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /history could not be fetched/);
  });

  test("GitHub gets one Authorization header, also when the checkout left its own", async () => {
    const seen = [];
    const server = http.createServer((q, s) => (seen.push(q.rawHeaders.filter((_, i) => i % 2 === 0 && /^authorization$/i.test(q.rawHeaders[i])).length), s.writeHead(404), s.end()));
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const url = `http://127.0.0.1:${server.address().port}`;
      const d = clone(origin());
      git(d, "remote", "set-url", "origin", `${url}/o/r`);
      git(d, "config", `http.${url}/.extraheader`, "AUTHORIZATION: basic b2xk");
      const env = { ...process.env, GITHUB_TOKEN: "not-a-real-token", GITHUB_SERVER_URL: url };
      delete env.NODE_TEST_CONTEXT;
      const child = spawn(process.execPath, [path.resolve(import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "../bin/test-gate.mjs"), "ci", "--base=origin/main"], { cwd: d, env, stdio: "ignore" });
      assert.equal(await new Promise((ok) => child.on("close", ok)), 2);
      assert.ok(seen.length && seen.every((n) => n === 1), JSON.stringify(seen));
    } finally {
      server.close();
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
