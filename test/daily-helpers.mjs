import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { makeProject, runCli } from "./helpers.mjs";

/** Shared by the daily-*.test.mjs files: a project with three tests, and a session that starts and stops in it. */
export const dirs = [];
export const git = (d, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: d, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
export const put = (d, name, text) => {
  fs.mkdirSync(path.dirname(path.join(d, name)), { recursive: true });
  fs.writeFileSync(path.join(d, name), text);
};
export const commit = (d) => (git(d, "add", "-A"), git(d, "commit", "-q", "-m", "work"));
export const config = (stopGate = {}, more = {}) => JSON.stringify({ checks: { unit: { cmd: "node --test --test-reporter=spec" } }, stopGate: { checks: ["unit"], ...stopGate }, ...more });
const HEAD = `import { test } from "node:test";\nimport assert from "node:assert/strict";\n`;
/** One test per name; a name that starts with "bad" fails. */
export const suite = (...names) => HEAD + names.map((n) => `test("${n}", () => assert.equal("${n}".startsWith("bad"), false));\n`).join("");
export const GIT = "node_modules/\n.env\n";

export function project(files, opts = {}) {
  const d = makeProject({ ...opts, files: { "test-gate.config.json": config(), "a.test.mjs": suite("one", "two", "three"), ".gitignore": GIT, ...files } });
  dirs.push(d);
  return d;
}
export const start = (d, id = "s") => runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: id, source: "startup", hook_event_name: "SessionStart" }));
export const stop = (d, active = false, id = "s") => {
  const r = runCli(d, ["hook", "stop"], JSON.stringify({ session_id: id, stop_hook_active: active }));
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
};
export const unit = (d, ...more) => runCli(d, ["unit", ...more]);
