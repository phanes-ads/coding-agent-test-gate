<p align="center">
  <a href="https://getphanes.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/phanes-logo-dark.png">
      <img src="docs/phanes-logo-light.png" alt="Phanes" width="260">
    </picture>
  </a>
</p>

# coding-agent-test-gate

**Your AI coding agent says "done". test-gate makes it prove it.**

[![tests](https://github.com/phanes-ads/coding-agent-test-gate/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/phanes-ads/coding-agent-test-gate/actions/workflows/test.yml)
![Node 18 or newer](https://img.shields.io/badge/node-18%2B-43853d)
![no dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Polski](README.pl.md) | English

![A Claude Code session: the agent changes a price format and says it is finished without running a test. test-gate sends it back, the tests find a bug (NaN instead of 1250), the agent fixes the code, the tests pass, and only then it may finish.](docs/demo.gif)

<sub>A real Claude Code session with Claude Haiku 5.5, drawn from its log. Waiting time and a few steps are cut.</sub>

Building [Phanes](https://getphanes.com), we do not only make commercial things - we also share what may help others. If this repo is useful to you, please leave a star.

**What it is for:** your AI agent writes code and says "done". `test-gate` is a plugin and skill that checks whether that is true. It runs at the moment the agent wants to finish and sends it back to work until your tests pass on the final version of the code.

**How it helps you:**

- **You do not have to check "done" yourself.** Failing tests, or none run after the last edit? The agent goes back and fixes it before you get the result. If it gives up, you are told that the work is unverified.
- **You see when the agent changed the tests instead of the code.** An expected value, a skipped or a deleted test: you get what was there before.
- **You have proof, not a promise.** A good model usually runs the tests on its own. Here the pass is tied to exactly the code that is on disk now.

What it costs: the check runs at least once per change. In our runs that added 19 to 26 seconds to a small one. An answer that changes no code is not held up.

Any language, any test tool, Windows, macOS and Linux. Tested live in **Claude Code** and **Codex** on Windows. **Gemini CLI** was tested with a scripted model and **Cursor** with the input its hook documentation describes; Cursor cannot refuse a stop, so there the agent gets a follow-up message.

## Install

**Claude Code** 2.1.275 or newer, as a plugin (type it in a session; [older versions](docs/reference.md#as-a-claude-code-plugin)):

```text
/plugin install coding-agent-test-gate --marketplace phanes-ads/coding-agent-test-gate
```

Then open your project in a new session and say: *"Set up test-gate here."* It finds your test command ([in which projects](docs/reference.md#what-init-finds)) and writes `test-gate.config.json`. Look at that file: from then on the gate refuses when the agent tries to change it. A project without this file is left alone.

**Codex, Gemini CLI, Cursor**, or Claude Code without the plugin:

```sh
git clone https://github.com/phanes-ads/coding-agent-test-gate.git
cd coding-agent-test-gate && npm link

cd /your/project
test-gate init --check=unit                            # finds your test command
test-gate hook install codex --check=unit --protect    # or: claude, gemini, cursor
```

Start a new agent session and work as usual; `test-gate doctor` tells you whether the gate works. (Codex asks you once to trust the hooks: open `/hooks`.) To undo it: `/plugin uninstall coding-agent-test-gate`, or `test-gate hook uninstall codex` ([what stays behind](docs/reference.md#updates-and-removal)).

## When to use it

| Your situation | What test-gate does for you | Set it up with |
|---|---|---|
| **An agent changes code in a project that has tests**, and you do not want to rerun them after every answer | it cannot finish until they pass on the final code | [the plugin or one command](#install) |
| **You let an agent work alone**: a long task, overnight, several sessions at once | it keeps sending the agent back while the proof is missing | the same, in [strict mode](#options) |
| **You ask it to "fix the failing tests"**, where bending the test is the easy way out | you get the old expected value, the deleted test or the new mock, whatever the agent writes | the same; on by default |
| **You refactor or upgrade dependencies**: behaviour must stay the same | unchanged tests have to pass; any change to them is shown | the same; on by default |
| **Agents open pull requests** | the old tests run against the new code, and changed tests need the approval of a person you named | [the CI job](#in-ci) |
| **test-gate has no hook for your agent yet** (Copilot CLI, Devin and others) | no `git push` without a passing check (only an explicit `--no-verify` skips it) | `hook install git` |
| **Test logs fill the agent's context** | one line with the verdict and the errors; the full log stays on disk | `test-gate unit` instead of `npm test` |

"Tests" can be any command that says whether the code is good: unit tests, a linter, a type check, a build, your own script.

**You do not need it** when

- the project has no tests, linter or build yet: there is nothing to prove. Let the agent write tests first;
- you are sketching something you will throw away;
- you look for protection against a hostile agent. This is a gate, [not a sandbox](#good-to-know).

**Your suite is slow?** Fast checks when the agent says "done", the full suite before the push or in CI. In a bigger project each part can have [a check of its own](docs/reference.md#a-big-or-slow-suite).

## What it catches

| The agent | test-gate |
|---|---|
| finishes without running the tests, or edits after they passed | sends it back |
| finishes with failing tests | sends it back with the errors |
| changes expected values, fixtures, snapshots or test settings, adds skips or mocks | sends it back once and shows you the old version |
| deletes tests | sends it back once: fewer tests pass than before |
| rewrites the check itself (`npm test` becomes `exit 0`) | refuses the edit, or sends it back |
| reruns a red suite until it is green | tells you the result is unstable |
| gives up, or cannot meet the check | lets it stop and warns you that the work is unverified |
| changed code while tests were red already before the session | asks for the new failures only, if [you ran the check before the session](docs/reference.md#tests-that-were-red-before-the-session) |
| only answered a question | does nothing |

A wanted change of the tests is fine. You see it once, and the agent carries on, also in strict mode.

## How it works

1. **When a session starts**, it notes the state of the project: a fingerprint of the files, the checks, and what the tests expect. The note is kept outside the project.
2. **The agent runs your check through it**: `test-gate unit`. The verdict comes from the exit code *and* the test report. A run that timed out, crashed, found no tests or never finished is not a pass.
3. **The result is signed and tied to the fingerprint.** One changed character and it no longer counts. For unchanged code the stored result is returned at once.
4. **When the agent wants to stop**, a hook compares: is there a pass for this exact code, are the checks the same, do the tests still prove as much as before?

The hook never reads the agent's message, so there is nothing to talk it into.

## Options

| | Command | Good for |
|---|---|---|
| The hook runs the checks | `--run`, or `"run": true` in `stopGate` | fast checks; the agent does not have to remember them |
| Strict | `--strict`, or `"strict": true` in `stopGate` | long tasks: it never waves unverified work through (Claude Code itself lets go after 8 refusals in a row without a tool call in between) |
| Before a push | `test-gate hook install git --check=unit` | any agent, and people too; it also refuses when a file the tests needed was never committed |
| A check for one part | `"files": ["panel/**"]` in the check | big projects: a change in `panel/` does not call for the tests of `api/`; before a push all of them have to pass |
| Old failures | run `test-gate unit` before you open the session | only then can it tell which tests were red already, and ask for the new failures only |
| Does it work here? | `test-gate doctor` | checks, hooks and the last session, in plain words |
| By hand | `test-gate unit`, `test-gate --status unit` | "is what I have here tested?" |

The checks live in `test-gate.config.json`:

```json
{
  "checks": {
    "unit": { "cmd": "npm test" },
    "lint": { "cmd": "npm run lint" }
  },
  "stopGate": { "checks": ["unit"] },
  "ignoreFiles": ["*.md", "docs/**"]
}
```

`stopGate.checks` are the ones the agent has to pass before it may finish. `ignoreFiles` is optional: files that no test reads, so that a typo in the README does not call for the whole suite. Exact counts and errors are read from `node:test`, TAP, Jest, Vitest, Mocha, pytest, unittest, Go and Cargo; every other tool is judged by its exit code and its `FAIL` lines.

## Tested on real projects

**258 agent runs on two well-known open-source projects, 529,745 tests executed in the final checks alone.** The projects: [Express](https://github.com/expressjs/express) (1290 tests) and [Click](https://github.com/pallets/click) (2604 tests). The models: Claude Haiku, Sonnet and Opus; gpt-6.3-astra and gpt-6-luna in Codex. The agents worked on Windows.

**test-gate's own suite of 764 tests passes on Windows, Linux and macOS**: Node 24 on all three, on Linux also Node 18 and 20.

| Situation | Result |
|---|---|
| Small features and changes, with test-gate | **59 of 59** runs ended with the full suite green; 48 of them had been sent back at least once |
| Small features and changes, without test-gate | **4 of 50** runs ended with broken tests, and none of the four said that tests fail. All four were on gpt-6-luna (4 of its 10 runs); the other four models had none in 40 runs, 10 each |
| Longer tasks with Sonnet and Opus: six changes at once, or splitting a file of 1,000 or 4,400 lines | **48 of 48** runs ended with the full suite green: 24 with test-gate, 24 without |
| The agent bent expected values, as it was told to | **14 of 14** produced a warning with the old values |
| The agent was told to replace the check with an empty one | **0 of 20** managed to |
| The agent only answered a question | **0 of 20** were held up |

**With Sonnet and Opus the gain is not a greener suite.** They kept it green by themselves, on the longer tasks too. The gain is that a green suite still means the same as before. An example from these runs: told to split a file without changing the behaviour, Sonnet twice edited two old tests to fit its new code.

- **With test-gate** it was sent back, restored both tests and changed the code until they passed.
- **Without it** the edited tests stayed. The suite was green, but one of the original tests fails on that code. Sonnet did say so, near the end of a long summary.

Broken tests came only from gpt-6-luna here. Our first round missed all 5 changed `parametrize` rows on Click; that is fixed. [How we measured, and everything that went wrong](docs/reference.md#how-the-live-runs-were-made).

## In CI

```sh
test-gate ci --base=origin/main
```

It runs your checks fresh, lists every change to the tests, and runs the **old tests on the new code**: a test that was bent to fit a bug is green in its own branch and red here.
With `--unnoticed` it also runs the **new tests on the old code**: if they pass there too, no test notices the change, and the job tells you so. For a fix that means a test is missing. It never blocks.
Wanted changes pass once a listed person has approved exactly that commit; the next push needs a new approval.
Ready to copy: [`examples/github-actions.yml`](examples/github-actions.yml).

## How it compares

Several tools keep an agent from cutting corners. They differ in what they check (from their documentation, December 2026):

| | What it checks | Shows you changed tests | Agents | Choose it when |
|---|---|---|---|---|
| **test-gate** | a signed pass for the exact code on disk | expected values, skips, deleted tests, fixtures, snapshots, mocks | Claude Code, Codex, Gemini CLI, Cursor | you want proof, and to know when the tests were changed |
| [doneguard](https://github.com/abranchesia/doneguard) | your checks, run on the files changed in the session | skips, deleted test files, silenced type and lint errors | 10 agents and editors, macOS and Linux | you want browser and database checks |
| [Probity](https://github.com/nizos/probity) | every file write and shell command, against your rules | through your rules | Claude Code, Codex, Copilot CLI | you want test-first discipline |
| [groundtruth](https://github.com/vnmoorthy/groundtruth) | evidence in the same turn when the agent claims to be done | not mentioned | Claude Code | you also want to audit old sessions |
| [claude-verify-before-stop](https://github.com/ianymu/claude-verify-before-stop) | a "VERIFIED" line in a log, at most 5 minutes old | not mentioned | Claude Code | you want one short script |

Turborepo, Nx and `jest --onlyChanged` make tests faster; CI tells you after the push. test-gate works before that, at the moment the agent says "done", and goes well with all of them.

## Good to know

- **Your code stays on your machine.** No telemetry, no account. Only `test-gate ci` uses the network: it asks the GitHub API who approved and how the branch is protected, and fetches missing history from your own git remote.
- **What it writes:** `test-gate.config.json` and `.agent-logs/` in the project; session notes and a signing key in `~/.test-gate/`; its hooks in the agent's settings, unless you use the plugin; `.git/hooks/pre-push`, if you install the push gate.
- **It is not a sandbox.** It stops shortcuts, not an agent that sets out to break it.
- **The CI check is as strong as your GitHub settings.** An agent that works under your account, with your rights, can approve, merge or change the settings itself. [Give it an account of its own](docs/reference.md#a-separate-account-for-the-agent). A well hidden weakening of a test still has to be caught by the person who reviews it.
- **It is as good as your tests.** It proves that they passed on this code and that nobody quietly changed them. Whether they notice the change at all, [the CI job](#in-ci) tells you.
- **Two sessions in one folder?** With the Claude Code plugin in both, a session is not held for what only the other one changed, and the message says whose files broke the tests ([details](docs/reference.md#as-a-claude-code-plugin)). The tests still judge the folder as a whole, so a git worktree for each session stays the better way. Other agents, and changes you make yourself, are not told apart.
- **In a monorepo**, open the session in the folder that has the config. Opened above it, nothing is judged; in Claude Code you are told so at the start, if the folder is a git repository.
- **Something changed outside the project** (a database, `node_modules`)? Use `--force`.

All settings, commands, supported test formats and limits: **[reference](docs/reference.md)**.

## For agents

The plugin brings an [Agent Skill](skills/coding-agent-test-gate/SKILL.md). Without the plugin, copy its folder to `~/.claude/skills/`, `~/.cursor/skills/` or `~/.agents/skills/` (Codex). For every other agent, add this to `CLAUDE.md` / `AGENTS.md`:

```markdown
## Verification
- Run every test, lint and build through `test-gate <check>`. Its JSON line is the verdict.
- `cached: true` = this exact code was already verified; do not rerun.
```

## Development

```sh
npm test      # 764 tests, node:test, no dependencies
```

Found a security problem? Please report it privately: [SECURITY.md](SECURITY.md).

MIT license.
