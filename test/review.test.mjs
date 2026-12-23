// Defects found by reading the whole code once more before the release.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { guardDecision } from "../src/hook.mjs";
import { readAssertions } from "../src/integrity.mjs";
import { makeProject, cleanup, runCli } from "./helpers.mjs";

const dirs = [];
after(() => dirs.forEach(cleanup));
const project = (files) => {
  const d = makeProject({ files });
  dirs.push(d);
  return d;
};
const denied = (command) => guardDecision({ tool_name: "Bash", tool_input: { command } }).deny;

for (const cmd of [
  "ls .agent-logs & rm -rf .agent-logs",
  "ls .agent-logs& rm -rf .agent-logs",
  "Get-ChildItem .agent-logs | Remove-Item -Recurse",
  "ls .agent-logs | % { del $_ }",
  "cat .agent-logs/last.json | sed s/false/true/ | sponge .agent-logs/last.json",
  "cat x .agent-logs/a | sort -o .agent-logs/last.json",
  "git diff --output=.agent-logs/last.json",
  "git log --output test-gate.config.json",
  "sed -n 'w .agent-logs/last.json' x",
  "git push origin x --no-verif",
  `bash -c "cat a; rm .agent-logs/last.json"`,
  "echo '{}' > test-gate.config.json",
]) test(`guard denies: ${cmd}`, () => assert.equal(denied(cmd), true));

for (const cmd of [
  `rg "a;b" .agent-logs`,
  `grep -E "cmd|checks" test-gate.config.json`,
  `grep "=> x" .agent-logs/x.log 2>&1 | head -5`,
  "sed -n 1,40p .agent-logs/x.log",
  "less .agent-logs/x.log",
  "cat .agent-logs/x.log | grep FAIL | sort | uniq -c",
  "Get-Content test-gate.config.json | ConvertFrom-Json | Select-Object checks",
  "git add test-gate.config.json && git commit -m 'add test-gate.config.json'",
  "echo .agent-logs/ >> .gitignore",
  `echo ".agent-logs/" >> .gitignore`,
  "npm run dev & npm test",
]) test(`guard allows: ${cmd}`, () => assert.equal(denied(cmd), false));

test("a large test file is read in seconds, also when brackets in regexes never close: the hook has a time limit", () => {
  const files = [
    ["a.test.js", (i) => `function f${i}(a { \n  const r = /[(]/; assert.ok(a); \n`],
    ["b.test.js", (i) => `const expected${i} = /[(]/;\nassert.ok(a${i});\n`],
    ["test_c.py", (i) => `def f${i}(a):\n    assert a == ${i}\n\nf${i}(${i})\n`],
    ["d.test.js", (i) => `const r${i} = /\`/; function g${i}(a) { assert.ok(a); }\ng${i}(${i});\n`],
  ];
  for (const [file, piece] of files) {
    const text = Array.from({ length: 9000 }, (_, i) => piece(i)).join("");
    const at = Date.now();
    readAssertions(text, file);
    assert.ok(Date.now() - at < 8000, `${file}: ${Date.now() - at} ms`);
  }
});

test("a broken config does not lock the user out: the prompt hook reports it and lets the prompt through", () => {
  const d = project({ "test-gate.config.json": "{ broken" });
  // exit 2 on UserPromptSubmit would erase what the user typed, also the request to repair the config
  const r = runCli(d, ["hook", "session-start"], JSON.stringify({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "x" }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(runCli(d, ["hook", "stop"], JSON.stringify({ session_id: "s" })).status, 2, "the stop is still refused");
});

test("stopGate.run in the config gives the installed hook the time to run the checks", () => {
  const d = project({ "test-gate.config.json": JSON.stringify({ checks: { unit: { cmd: "node pass.mjs" } }, stopGate: { run: true } }) });
  runCli(d, ["hook", "install", "claude"]);
  const { hooks } = JSON.parse(fs.readFileSync(path.join(d, ".claude", "settings.json"), "utf8"));
  assert.equal(hooks.Stop[0].hooks[0].timeout, 600);
  runCli(d, ["hook", "install", "gemini"]);
  const g = JSON.parse(fs.readFileSync(path.join(d, ".gemini", "settings.json"), "utf8"));
  assert.equal(g.hooks.AfterAgent[0].hooks[0].timeout, 600_000);
});
