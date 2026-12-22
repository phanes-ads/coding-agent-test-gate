import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateConfig, loadConfig } from "../src/config.mjs";
import { Redactor, Capture } from "../src/output.mjs";
import { lastResult } from "../src/run.mjs";
import { BIN, makeProject, cleanup, runCli } from "./helpers.mjs";

const dirs = [];
const project = (opts) => {
  const d = makeProject(opts);
  dirs.push(d);
  return d;
};
after(() => dirs.forEach(cleanup));
const cfg = (o) => ({ "agent-verify.config.json": JSON.stringify(o) });

// ---- config validation ----

test("config: a mistyped key is an error, not a silently disabled safeguard", () => {
  const d = project({ files: cfg({ checks: { u: { cmd: "node pass.mjs", expectSumary: "^ALL TESTS OK$" } } }) });
  const r = runCli(d, ["u"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown key "expectSumary"/);
});

test("config: wrong types and invalid regexes are listed together", () => {
  const errs = validateConfig({ timeoutMs: "abc", contextLines: -1, okLine: "(", format: "nope", redact: "yes", hashFiles: "x", hashEnv: 5, stopGate: { checks: "unit", strict: 1, nope: 1 }, checks: { a: { cmd: "" }, b: { cmd: "x", timeoutMs: 0, expectSummary: "[" }, c: 5 } });
  const text = errs.join("\n");
  for (const needle of ["timeoutMs must be", "contextLines must be", "okLine is not a valid", "format must be one of", "redact must be", "hashFiles must be", "hashEnv must be", "stopGate.checks must be", "stopGate.strict must be", 'unknown key "nope"', 'checks.a has no "cmd"', "checks.b.timeoutMs", "checks.b.expectSummary is not a valid", "checks.c must be an object"]) {
    assert.ok(text.includes(needle), `missing: ${needle}\n${text}`);
  }
});

test("config: a top-level array or null is rejected, $-keys (like $schema) are allowed", () => {
  assert.ok(validateConfig([]).length);
  assert.ok(validateConfig(null).length);
  assert.deepEqual(validateConfig({ $schema: "x", _note: "y", checks: {} }), []);
});

test("config: logsDir must not be the project or one of its parents", () => {
  for (const logsDir of [".", "..", "./"]) {
    const d = project({ files: cfg({ logsDir }) });
    assert.throws(() => loadConfig(d), /logsDir/);
  }
  const d = project({ files: cfg({ logsDir: "out/logs" }) });
  assert.equal(loadConfig(d).logsDir, "out/logs");
});

test("a huge timeout does not become an instant timeout", () => {
  const d = project();
  const r = runCli(d, ["--timeout=99999999999", "node pass.mjs"]);
  assert.equal(r.status, 0);
  assert.equal(r.json.ok, true);
});

// ---- the working directory and the cache file ----

test("--cwd that does not exist is an error and creates nothing", () => {
  const d = project();
  const ghost = path.join(d, "no", "such", "dir");
  const r = runCli(d, ["node -e 1", `--cwd=${ghost}`]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /does not exist/);
  assert.equal(fs.existsSync(path.join(d, "no")), false);
});

test("a cache file that is valid JSON of the wrong shape is treated as empty, not a crash", () => {
  for (const bad of ["null", "[1]", '"x"', "7", '{"results":null}', '{"results":[1]}']) {
    const d = project();
    fs.mkdirSync(path.join(d, ".agent-logs"));
    fs.writeFileSync(path.join(d, ".agent-logs", "last.json"), bad);
    const r = runCli(d, ["node pass.mjs"]);
    assert.equal(r.status, 0, `cache ${bad}: ${r.stderr}`);
    assert.equal(r.json.ok, true);
    assert.equal(runCli(d, ["node pass.mjs"]).json.cached, true, `cache ${bad} is repaired by the run`);
  }
});

test("a command named like an Object.prototype member never reads inherited data", () => {
  const d = project();
  const config = loadConfig(d);
  assert.equal(lastResult({ root: d, config, check: { name: "c", cmd: "constructor" } }), null);
  assert.equal(lastResult({ root: d, config, check: { name: "c", cmd: "__proto__" } }), null);
});

test("runs that finish together do not lose each other's results", async () => {
  const d = project();
  const n = 10;
  const codes = await Promise.all(
    Array.from({ length: n }, (_, i) =>
      new Promise((resolve) => {
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        spawn(process.execPath, [BIN, `node -e "console.log(${i})"`], { cwd: d, env, stdio: "ignore" }).on("close", resolve);
      }),
    ),
  );
  assert.deepEqual(codes, Array(n).fill(0));
  const last = JSON.parse(fs.readFileSync(path.join(d, ".agent-logs", "last.json"), "utf8"));
  assert.equal(Object.keys(last.results).length, n);
  assert.equal(fs.existsSync(path.join(d, ".agent-logs", "last.json.lock")), false, "the lock file is removed");
});

// ---- output: secrets and size ----

const SECRET = "s3cr3t-value-abcdef123456";
const printSecret = `console.log("FAIL deploy"); console.log("  deploying with ${SECRET}"); process.exit(1);`;

test("a secret from the environment never reaches the report or the log", () => {
  const d = project({ files: { "leak.mjs": printSecret } });
  const env = { ...process.env, DEPLOY_API_TOKEN: SECRET };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnCli(d, ["node leak.mjs"], env);
  assert.equal(r.json.ok, false);
  assert.ok(!r.stdout.includes(SECRET), "report is clean");
  assert.match(r.stdout, /REDACTED:DEPLOY_API_TOKEN/);
  assert.match(fs.readFileSync(path.join(d, r.json.logPath), "utf8"), /REDACTED:DEPLOY_API_TOKEN/);
  assert.ok(!fs.readFileSync(path.join(d, r.json.logPath), "utf8").includes(SECRET), "log is clean");
});

test('"redact": false keeps the raw output', () => {
  const d = project({ files: { "leak.mjs": printSecret, ...cfg({ redact: false }) } });
  const env = { ...process.env, DEPLOY_API_TOKEN: SECRET };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnCli(d, ["node leak.mjs"], env);
  assert.ok(r.stdout.includes(SECRET));
});

function spawnCli(cwd, args, env) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env, timeout: 60_000 });
  const lines = (r.stdout || "").split(/\r?\n/).filter(Boolean);
  let json = null;
  try {
    json = JSON.parse(lines[lines.length - 1]);
  } catch {}
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", json };
}

test("Redactor: well-known token shapes, URL passwords, bearer headers, key=value, private keys", () => {
  const r = new Redactor({});
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r";
  const cases = [
    ["key sk-abcdefghijklmnopqrstuvwxyz0123", "sk-abcdef"],
    ["gh ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdef"],
    ["aws AKIAABCDEFGHIJKLMNOP here", "AKIAABCDEF"],
    ["slack xoxb-1234567890-abcdefghij", "xoxb-12345"],
    [`jwt ${jwt}`, "eyJhbGci"],
    ["clone https://user:hunter2hunter2@example.com/x.git", "hunter2hunter2"],
    ["Authorization: Bearer abcdef1234567890", "abcdef1234567890"],
    ['{"password": "correct-horse-battery"}', "correct-horse-battery"],
    ["api_key=ABCDEFGH12345678", "ABCDEFGH12345678"],
  ];
  for (const [line, leaked] of cases) {
    const out = r.line(line);
    assert.ok(!out.includes(leaked), `${line} -> ${out}`);
    assert.match(out, /REDACTED/);
  }
  assert.equal(r.line("-----BEGIN RSA PRIVATE KEY-----"), "[REDACTED:private-key]");
  assert.equal(r.line("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"), "[REDACTED:private-key]");
  assert.equal(r.line("-----END RSA PRIVATE KEY-----"), "[REDACTED:private-key]");
  assert.equal(r.line("back to normal"), "back to normal");
});

test("Redactor: ordinary test output is left alone", () => {
  const r = new Redactor({ PATH: "/usr/bin:/bin", API_TOKEN: "short" });
  for (const line of ["✔ adds (0.5ms)", "FAIL token expired", "  expected 'abc' to equal 'abd'", "Ran 3 tests in 0.001s", "password is required", "ℹ tests 3"]) assert.equal(r.line(line), line);
});

test("Capture: a multi-byte character split across chunks survives, CRLF is kept, the log gets everything", () => {
  const written = [];
  const c = new Capture({ write: (s) => written.push(s) }, { limitBytes: 1_000_000, redact: true, env: {} });
  const euro = Buffer.from("zażółć ✔ 🚀\r\nline2\n");
  for (let i = 0; i < euro.length; i++) c.write(euro.subarray(i, i + 1)); // one byte at a time
  c.end();
  assert.equal(c.text(), "zażółć ✔ 🚀\r\nline2\n");
  assert.equal(written.join(""), c.text());
  assert.equal(c.logBytes, Buffer.byteLength(c.text()));
});

test("Capture: a big output keeps the beginning and the end, drops the middle from memory and says so", () => {
  const written = [];
  const c = new Capture({ write: (s) => written.push(s) }, { limitBytes: 4096, redact: false });
  for (let i = 0; i < 2000; i++) c.write(`line ${i}\n`);
  c.end();
  const t = c.text();
  assert.ok(t.startsWith("line 0\n"));
  assert.ok(t.endsWith("line 1999\n"));
  assert.ok(c.omittedBytes > 0);
  assert.match(t, /bytes of output were dropped here/);
  assert.ok(t.length < 6000);
  assert.ok(written.join("").includes("line 1000\n"), "the log still has the middle");
});

test("a huge output with a failing line in the dropped middle cannot pass without proof of completeness", () => {
  const script = `for (let i = 0; i < 20000; i++) console.log("line " + i + (i === 10000 ? " FAIL in the middle" : "")); console.log("done");`;
  const d = project({ files: { "big.mjs": script, ...cfg({ outputLimitBytes: 8192, checks: { big: { cmd: "node big.mjs" }, bigok: { cmd: "node big.mjs", expectSummary: "^done$" } } }) } });
  const bad = runCli(d, ["big"]);
  assert.equal(bad.json.ok, false);
  assert.match(bad.json.reason, /dropped/);
  assert.ok(bad.json.outputOmittedBytes > 0);
  assert.ok(bad.stdout.length < 20000, "the report stays small");
  const full = fs.readFileSync(path.join(d, bad.json.logPath), "utf8");
  assert.ok(full.includes("line 10000 FAIL in the middle"), "the log keeps everything");
});

test("config: every parser can be named as a format", () => {
  for (const format of ["auto", "node-test", "tap", "unittest", "pytest", "jest", "lines"]) assert.deepEqual(validateConfig({ format }), []);
});

test("a timeout kills the whole process tree, grandchildren included", async () => {
  const parent = `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
    fs.writeFileSync("kid.pid", String(kid.pid));
    console.log("OK  started");
    setInterval(() => {}, 1000);
  `;
  const d = project({ files: { "parent.mjs": parent } });
  const r = runCli(d, ["--timeout=1500", "node parent.mjs"]);
  assert.equal(r.json.ok, false);
  assert.equal(r.status, 124);
  const pid = Number(fs.readFileSync(path.join(d, "kid.pid"), "utf8"));
  await new Promise((res) => setTimeout(res, 500));
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  if (alive) process.kill(pid, "SIGKILL"); // do not leave it behind if the assertion fails
  assert.equal(alive, false, "the grandchild must be dead");
});

test("a command that cannot start is a failure with a reason, not a crash or a hang", () => {
  const d = project();
  const r = runCli(d, ["definitely-not-a-real-command-xyz"]);
  assert.equal(r.json.ok, false);
  assert.notEqual(r.status, 0);
});

test("a command line with quotes, spaces and non-ASCII characters runs as typed", () => {
  const d = project();
  const r = runCli(d, [`node -e "console.log('zażółć gęślą jaźń \u2713')"`]);
  assert.equal(r.json.ok, true);
  assert.match(fs.readFileSync(path.join(d, r.json.logPath), "utf8"), /zażółć gęślą jaźń ✓/);
});
