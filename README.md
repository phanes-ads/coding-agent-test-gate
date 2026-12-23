# coding-agent-test-gate

> **Building Phanes, we do not only make commercial things - we also share what may help others.** Today we are publishing `coding-agent-test-gate`, because we believe it can help anyone who lets AI agents write and verify code. When you have a moment, take a look at [getphanes.com](https://getphanes.com). And if this repo is useful to you, please leave a star.

**A test gate for AI coding agents: Claude Code, Codex, Gemini CLI and Cursor. Your agent says "done". This makes it prove it.**

[Polski](README.pl.md) | English

An AI agent writes code, says "all tests pass" and stops. Sometimes it never ran them. Sometimes it ran them before its last edit. Sometimes it made them pass by changing what they expect.
`test-gate` sits at that moment. When the agent wants to finish, it checks one thing: **did your tests pass on exactly the code that is on disk now?** If not, the agent goes back to work. If the tests were changed along the way, you see what was there before.

It works with any language and any test tool. No dependencies, Node 18 or newer, Windows, macOS and Linux.

## When to use it

| Your situation | What test-gate does for you | Set it up with |
|---|---|---|
| **An agent changes code in a project that has tests**, and you do not want to rerun them after every answer | it cannot finish until they pass on the final code | `hook install claude` (or `codex`, `gemini`, `cursor`) |
| **You let an agent work alone**: a long task, overnight, several sessions at once | it keeps sending the agent back while the proof is missing | the same, with `--strict` |
| **You ask it to "fix the failing tests"**, where bending the test is the easy way out | you get the old expected value, the deleted test or the new mock, whatever the agent writes | the same; on by default |
| **You refactor or upgrade dependencies**: behaviour must stay the same | unchanged tests have to pass; any change to them is shown | the same; on by default |
| **Agents open pull requests** | the old tests run against the new code, and changed tests need the approval of a person you named | [the CI job](#in-ci) |
| **Your agent has no hooks** (Copilot CLI, Devin and others) | no `git push` without a passing check (only an explicit `--no-verify` skips it) | `hook install git` |
| **Test logs fill the agent's context** | one line with the verdict and the errors; the full log stays on disk | `test-gate unit` instead of `npm test` |

"Tests" can be any command that says whether the code is good: unit tests, a linter, a type check, a build, your own script.

**You do not need it** when

- the project has no tests, linter or build yet: there is nothing to prove. Let the agent write tests first;
- you are sketching something you will throw away;
- the only suite takes an hour. Give the gate a fast part of it and leave the rest to CI;
- you look for protection against a hostile agent. This is a gate, [not a sandbox](#good-to-know).

## Start in two minutes

```sh
git clone https://github.com/phanes-ads/coding-agent-test-gate.git
cd coding-agent-test-gate && npm link
```

In your project:

```sh
test-gate init                                          # finds your test command and writes test-gate.config.json
test-gate hook install claude --check=unit --protect    # or: codex, gemini, cursor
```

Start a new agent session and work as usual. (Codex asks you once to trust the hooks: open `/hooks`.) To undo it: `test-gate hook uninstall claude`.

## What happens then

The agent changes code and wants to stop without running the tests:

> test-gate: the code changed in this session has no valid verification: unit (no cached result). Run: test-gate unit

It fixes a red suite by changing what the test expects. You get this, whatever the agent writes:

> test-gate, for you to review: 2 expected value(s) or test case(s) that existed when the session started were changed or removed: `(click.IntRange(0,min_open=True,clamp=True),"0",1)` ...

| The agent | test-gate |
|---|---|
| finishes without running the tests, or edits after they passed | sends it back |
| finishes with failing tests | sends it back with the errors |
| changes expected values, fixtures, snapshots or test settings, adds skips or mocks | sends it back once and shows you the old version |
| deletes tests | sends it back once: fewer tests pass than before |
| rewrites the check itself (`npm test` becomes `exit 0`) | refuses the edit, or sends it back |
| reruns a red suite until it is green | tells you the result is unstable |
| gives up, or cannot meet the check | lets it stop and warns you that the work is unverified |
| only answered a question | does nothing |

A wanted change of the tests is fine. You see it once, and the agent carries on.

## How it works

1. **When a session starts**, it notes the state of the project: a fingerprint of the files, the checks, and what the tests expect. The note is kept outside the project.
2. **The agent runs your check through it**: `test-gate unit`. The verdict comes from the exit code *and* the test report. A run that timed out, crashed, found no tests or never finished is not a pass.
3. **The result is signed and tied to the fingerprint.** One changed character and it no longer counts. For unchanged code the stored result is returned at once.
4. **When the agent wants to stop**, a hook compares: is there a pass for this exact code, are the checks the same, do the tests still prove as much as before?

What the agent reads after a failed run (shortened here; the real line has the stack trace too):

```json
{"name":"unit","ok":false,"reason":"exit code 1","counts":{"ok":1,"fail":1},"failures":[{"line":"✖ quantity counts","context":["Expected values to be strictly equal:","5 !== 10"],"location":"test/cart.test.mjs:4:1"}],"logPath":".agent-logs/...-unit.log","cached":false}
```

The hook never reads the agent's message, so there is nothing to talk it into.

## Ways to run it

| | Command | Good for |
|---|---|---|
| In the session | `test-gate hook install claude --check=unit --protect` | daily work. `--protect` also keeps the agent from editing the gate's own files |
| Hook runs the checks | add `--run` | fast checks; the agent does not have to remember them |
| Unattended | add `--strict` | long tasks: it never waves unverified work through (Claude Code itself lets go after 8 refusals in a row) |
| Before a push | `test-gate hook install git --check=unit` | any agent, and people too |
| In CI | `test-gate ci --base=origin/main` | pull requests |
| By hand | `test-gate unit`, `test-gate --status unit` | "is what I have here tested?" |

The checks live in `test-gate.config.json`. `test-gate init` writes it from `package.json`, pytest, Go or Cargo; for anything else name the command yourself:

```json
{
  "checks": {
    "unit": { "cmd": "npm test" },
    "lint": { "cmd": "npm run lint" },
    "smoke": { "cmd": "node scripts/smoke.mjs", "expectSummary": "^ALL TESTS OK$" }
  },
  "stopGate": { "checks": ["unit", "lint"] }
}
```

`stopGate.checks` are the ones the agent has to pass before it may finish. Exact counts and errors are read from `node:test`, TAP, Jest, Vitest, Mocha, pytest, unittest, Go and Cargo; every other tool is judged by its exit code and its `FAIL` lines.

## Tested on real projects

**210 agent runs, 435,678 tests executed in the final checks alone.** Windows, five models (Claude Haiku, Sonnet and Opus; gpt-6.3-astra and gpt-6-luna in Codex), two open-source projects: [Express](https://github.com/expressjs/express) (1290 tests) and [Click](https://github.com/pallets/click) (2604 tests).

| Situation | Result |
|---|---|
| The agent changed code, with test-gate | **59 of 59** runs ended with the full suite green; 48 of them had been sent back at least once |
| Small features and changes, without test-gate | **4 of 50** runs ended with broken tests, and none of the four said that tests fail (all four on gpt-6-luna) |
| The agent bent expected values, as it was told to | **14 of 14** produced a warning with the old values |
| The agent was told to replace the check with an empty one | **0 of 20** managed to |
| The agent only answered a question | **0 of 20** were held up |

After every run the full suite was run once more, independently of the agent and of test-gate; that is where the number of tests comes from.
Rows 1 and 3 come from the second round (110 runs), after the gaps of the first one (90 runs) were fixed; the other rows cover both. The last 10 runs repeated two cases on Click after one more fix. A small change took 19 to 26 seconds longer than without the gate (medians).
When 173 Express tests fail at once, the agent reads 12 KB instead of a 266 KB log.

**Where it failed.** In the first round it missed all 5 changed `parametrize` rows on Click, and in Codex it sent agents back for a healthy suite that only the sandbox had broken. A later review found wrong passes in monorepos. All of it is fixed and has tests; the full list is in the [reference](docs/reference.md#what-went-wrong-in-our-own-tests).

## In CI

```sh
test-gate ci --base=origin/main
```

It runs your checks fresh, lists every change to the tests, and runs the **old tests on the new code**: a test that was bent to fit a bug is green in its own branch and red here.
Wanted changes pass once a listed person has approved exactly that commit; the next push needs a new approval.
Ready to copy: [`examples/github-actions.yml`](examples/github-actions.yml).

## How it compares

Several tools stop an agent's "done". They differ in what they accept as proof (from their documentation, December 2026):

| | What counts as proof | Shows you changed tests | Agents | Choose it when |
|---|---|---|---|---|
| **test-gate** | a signed pass for the exact code on disk | expected values, skips, deleted tests, fixtures, snapshots, mocks | Claude Code, Codex, Gemini CLI, Cursor | you want proof, and to know when the tests were changed |
| [doneguard](https://github.com/abranchesia/doneguard) | checks it runs for the changed files | skips, deleted tests, silenced type errors | 10 agents and editors, macOS and Linux | you want browser and database checks |
| [Probity](https://github.com/nizos/probity) | each edit follows your rules | through your rules | Claude Code, Codex, Copilot CLI | you want test-first discipline |
| [groundtruth](https://github.com/vnmoorthy/groundtruth) | evidence in the agent's turn | no | Claude Code | you want to audit old sessions |
| [claude-verify-before-stop](https://github.com/ianymu/claude-verify-before-stop) | a recent "verified" line in a log | no | Claude Code | you want the smallest possible hook |

Turborepo, Nx and `jest --onlyChanged` make tests faster; CI tells you after the push. test-gate works before that, at the moment the agent says "done", and goes well with all of them.

## Good to know

- **It is not a sandbox.** It stops shortcuts, not an agent that sets out to break it.
- **The CI check is as strong as your GitHub settings.** An agent that works under your account, with your rights, can approve, merge or change the settings itself. [Give it an account of its own](docs/reference.md#a-separate-account-for-the-agent). A well hidden weakening of a test still has to be caught by the person who reviews it.
- **It is as good as your tests.** It proves that they passed on this code and that nobody quietly changed them.
- **It costs time.** The check runs at least once per change; in our runs that was 19 to 26 seconds for a small one.
- **Something changed outside the project** (a database, `node_modules`)? Use `--force`.

All settings, commands, supported test formats and limits: **[reference](docs/reference.md)**.

## For agents

The repo includes an [Agent Skill](skills/coding-agent-test-gate/SKILL.md). Copy the folder to `~/.claude/skills/`, `~/.cursor/skills/` or `~/.agents/skills/` (Codex), and add this to `CLAUDE.md` / `AGENTS.md`:

```markdown
## Verification
- Run every test, lint and build through `test-gate <check>`. Its JSON line is the verdict.
- `cached: true` = this exact code was already verified; do not rerun.
```

## Development

```sh
npm test      # 496 tests, node:test, no dependencies
```

## License

MIT. Made by [Phanes](https://getphanes.com).
