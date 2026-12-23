import { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { makeProject, cleanup, BIN } from "./helpers.mjs";

// The approval of a pull request: bound to one commit, given by a listed person who is not the author, read from the base.
// GitHub is a small local server here; the shape of its answers was copied from real pull requests.
const dirs = [];
const servers = [];
after(() => (servers.forEach((s) => s.close()), dirs.forEach(cleanup)));
export const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...a], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
export const T = (want) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/m.mjs";\ntest("adds", () => assert.equal(add(2, 2), ${want}));\n`;
export const cfg = (approval, more = {}) => JSON.stringify({ checks: { unit: { cmd: "node test/m.test.mjs" } }, stopGate: { checks: ["unit"] }, ...(approval ? { approval } : {}), ...more });
export const put = (d, f, text) => (fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }), fs.writeFileSync(path.join(d, f), text));
export const commit = (d, m = "work") => (git(d, "add", "-A"), git(d, "commit", "-q", "-m", m), git(d, "rev-parse", "HEAD"));
export const LIST = { people: ["Owner"] };

/** A pull request that adapts a test to a bug: green by itself, a problem until a person has approved it. */
export function pull({ approval = LIST, files = {}, change = {} } = {}) {
  const d = makeProject({ files: { "src/m.mjs": "export const add = (a, b) => a + b;\n", "test/m.test.mjs": T(4), "test-gate.config.json": cfg(approval), ".gitignore": ".agent-logs/\n", ...files } });
  dirs.push(d);
  git(d, "branch", "base");
  put(d, "src/m.mjs", "export const add = (a, b) => a - b;\n");
  put(d, "test/m.test.mjs", T(0));
  for (const [f, text] of Object.entries(change)) put(d, f, text);
  return { d, head: commit(d) };
}
let clock = 0;
export const review = (state, commit_id, login = "owner", more = {}) => ({ id: ++clock, state, commit_id, user: login && { login, type: "User" }, body: "", submitted_at: new Date(1.8e12 + clock * 1000).toISOString(), ...more });

/** Runs `test-gate ci` like a GitHub job, against a fake API. `api` maps a path to an answer or to a function. */
export async function ci({ d, head }, { reviews = [], events = [], author = "agent", api = {}, env = {}, args = [], live = head, event } = {}) {
  const asked = [];
  const routes = {
    "/repos/o/r/pulls/7": { number: 7, user: { login: author, type: "User" }, head: { sha: live }, base: { ref: "main" } },
    "/repos/o/r/pulls/7/reviews": reviews,
    "/repos/o/r/issues/7/events": events,
    "/repos/o/r/contents/test-gate.config.json": { sha: git(d, "rev-parse", "base:test-gate.config.json") },
    ...api,
  };
  const server = http.createServer((q, s) => {
    const url = new URL(q.url, "http://x");
    asked.push({ url: q.url, auth: q.headers.authorization });
    let a = routes[decodeURIComponent(url.pathname)];
    if (typeof a === "function") return a(url, s);
    if (a === undefined) return (s.writeHead(404), s.end(`{"message":"Not Found"}`));
    if (Array.isArray(a)) a = a.slice((Number(url.searchParams.get("page") ?? 1) - 1) * 100, Number(url.searchParams.get("page") ?? 1) * 100);
    s.end(JSON.stringify(a));
  });
  servers.push(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-event-"));
  dirs.push(box);
  fs.writeFileSync(path.join(box, "event.json"), JSON.stringify(event ?? { pull_request: { number: 7, head: { sha: head }, base: { ref: "main" } } }));
  const e = { ...process.env, GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "test-token", GITHUB_EVENT_PATH: path.join(box, "event.json"), GITHUB_JOB: "test-gate", ...env };
  delete e.NODE_TEST_CONTEXT;
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
  const child = spawn(process.execPath, [BIN, "ci", "--base=base", ...args], { cwd: d, env: e });
  let out = "";
  let err = "";
  child.stdout.on("data", (x) => (out += x));
  child.stderr.on("data", (x) => (err += x));
  const status = await new Promise((r) => child.on("close", r));
  server.close();
  const line = out.trim().split("\n").pop();
  return { status, json: line.startsWith("{") ? JSON.parse(line) : null, err, asked };
}
/** An event of the pull request's history, at the time of the clock. */
export const happened = (event, login = "agent", more = {}) => ({ id: ++clock, event, actor: { login }, created_at: new Date(1.8e12 + clock * 1000).toISOString(), ...more });
export const refused = (r, why) => {
  assert.equal(r.status, 1, r.err);
  assert.equal(r.json.approval.granted, false);
  assert.match(r.json.approval.reason, why);
  assert.ok(r.json.problems.some((p) => /assertion/.test(p)), "the findings stay problems");
  assert.deepEqual(r.json.accepted, []);
};
